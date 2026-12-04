#include "thin_internal.h"

static void stdio_spawn_reset(StdioSpawn *sp) {
  if (sp->ready_r >= 0) close(sp->ready_r);
  if (sp->browse_fd >= 0) close(sp->browse_fd);
  sp->active = false;
  sp->browse_fd = -1;
  sp->ready_r = -1;
  sp->ready_closed = false;
  sp->ready_got_r = false;
  sp->we_spawned = false;
  sp->deadline = 0;
  sp->start_mono = 0.0;
}

bool stdio_spawn_begin(StdioSpawn *sp, const StdioConfig *cfg, int *sock_fd) {
  if (sp->active) return true;
  int browse_fd = open_browse_dir_for_spawn(cfg->data_root);
  if (browse_fd < 0) return false;
  int64_t deadline = now_ms() + CONNECT_WAIT_MS;
  int existing = connect_at_browse(browse_fd, cfg->key_hex, deadline);
  if (existing >= 0) {
    close(browse_fd);
    *sock_fd = existing;
    return true;
  }
  sp->active = true;
  sp->browse_fd = browse_fd;
  sp->ready_r = -1;
  sp->ready_closed = false;
  sp->ready_got_r = false;
  sp->we_spawned = false;
  sp->deadline = deadline;
  sp->start_mono = mono_ms();
  if (!lock_is_held_at(browse_fd, cfg->key_hex)) {
    bool write_timed_out = false;
    int rfd = launch_daemon_process(
        browse_fd, cfg->core_path, cfg->data_root, cfg->key_hex, cfg->owner_hex, cfg->session, cfg->ns,
        cfg->port_num, cfg->data_dir, cfg->debug, cfg->no_auto_dialog, cfg->has_pin, cfg->pin_val,
        deadline, &write_timed_out);
    if (rfd < 0) {
      stdio_spawn_reset(sp);
      return false;
    }
    sp->we_spawned = true;
    sp->ready_r = rfd;
  }
  return true;
}

static void stdio_fail_all_slots(
    StdioSlot slots[STDIO_MAX_INFLIGHT],
    size_t *in_flight,
    Buf *stdout_out,
    const char *code,
    const char *msg) {
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (slots[i].active) {
      stdio_queue_err(stdout_out, slots[i].caller_id_json, 1, code, msg);
      free(slots[i].pending_wire);
      slots[i].pending_wire = NULL;
      slots[i].pending_wire_len = 0;
      free(slots[i].caller_id_json);
      slots[i].caller_id_json = NULL;
      slots[i].active = false;
    }
  }
  *in_flight = 0;
}

static bool stdio_flush_pending_wires(
    StdioSlot slots[STDIO_MAX_INFLIGHT],
    Buf *daemon_out,
    bool tag_spawned,
    double spawn_ms) {
  size_t order[STDIO_MAX_INFLIGHT];
  size_t n = 0;
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (slots[i].active && slots[i].pending_wire != NULL) order[n++] = i;
  }
  for (size_t i = 1; i < n; i++) {
    size_t key = order[i];
    int64_t key_id = slots[key].req_id;
    size_t j = i;
    while (j > 0 && slots[order[j - 1]].req_id > key_id) {
      order[j] = order[j - 1];
      j--;
    }
    order[j] = key;
  }
  bool tagged = false;
  for (size_t k = 0; k < n; k++) {
    size_t i = order[k];
    buf_put(daemon_out, slots[i].pending_wire, slots[i].pending_wire_len);
    char tail[128];
    int tlen = snprintf(tail, sizeof(tail), ",\"thin_daemon_spawned\":true,\"thin_daemon_start_ms\":%.3f}\n", spawn_ms);
    if (tag_spawned && !tagged && tlen > 0 && slots[i].pending_wire_len + (size_t)tlen <= MAX_REQUEST_BYTES) {
      buf_put(daemon_out, tail, (size_t)tlen);
      tagged = true;
    } else {
      buf_puts(daemon_out, "}\n");
    }
    free(slots[i].pending_wire);
    slots[i].pending_wire = NULL;
    slots[i].pending_wire_len = 0;
    if (daemon_out->oom) return false;
  }
  return true;
}

static bool stdio_spawn_step(
    StdioSpawn *sp,
    const StdioConfig *cfg,
    int *sock_fd,
    StdioSlot slots[STDIO_MAX_INFLIGHT],
    size_t *in_flight,
    Buf *daemon_out,
    Buf *stdout_out) {
  if (!sp->active) return true;
  int fd = connect_at_browse(sp->browse_fd, cfg->key_hex, sp->deadline);
  if (fd >= 0) {
    double spawn_ms = mono_ms() - sp->start_mono;
    if (spawn_ms < 0.0) spawn_ms = 0.0;
    bool tag_spawned = sp->we_spawned && sp->ready_got_r;
    stdio_spawn_reset(sp);
    *sock_fd = fd;
    return stdio_flush_pending_wires(slots, daemon_out, tag_spawned, spawn_ms);
  }
  if (now_ms() >= sp->deadline) {
    stdio_spawn_reset(sp);
    stdio_fail_all_slots(slots, in_flight, stdout_out, "daemon_gone", "the ardia browse daemon didn't start in 15 s");
    return true;
  }
  if (!sp->we_spawned && !lock_is_held_at(sp->browse_fd, cfg->key_hex)) {
    fd = connect_at_browse(sp->browse_fd, cfg->key_hex, sp->deadline);
    if (fd >= 0) {
      stdio_spawn_reset(sp);
      *sock_fd = fd;
      return stdio_flush_pending_wires(slots, daemon_out, false, 0.0);
    }
    bool write_timed_out = false;
    int rfd = launch_daemon_process(
        sp->browse_fd, cfg->core_path, cfg->data_root, cfg->key_hex, cfg->owner_hex, cfg->session, cfg->ns,
        cfg->port_num, cfg->data_dir, cfg->debug, cfg->no_auto_dialog, cfg->has_pin, cfg->pin_val,
        sp->deadline, &write_timed_out);
    if (rfd < 0) {
      stdio_spawn_reset(sp);
      stdio_fail_all_slots(
          slots, in_flight, stdout_out, "daemon_gone",
          write_timed_out ? "the ardia browse daemon didn't start in 15 s" : "the browse daemon disconnected");
      return true;
    }
    sp->we_spawned = true;
    sp->ready_r = rfd;
    return true;
  }
  if (sp->we_spawned && sp->ready_closed && !sp->ready_got_r && !lock_is_held_at(sp->browse_fd, cfg->key_hex)) {
    fd = connect_at_browse(sp->browse_fd, cfg->key_hex, sp->deadline);
    if (fd >= 0) {
      stdio_spawn_reset(sp);
      *sock_fd = fd;
      return stdio_flush_pending_wires(slots, daemon_out, false, 0.0);
    }
    stdio_spawn_reset(sp);
    stdio_fail_all_slots(slots, in_flight, stdout_out, "daemon_gone", "the browse daemon disconnected");
    return true;
  }
  return true;
}

static bool stdio_flush_stdout_remaining(Buf *stdout_out, size_t *stdout_out_off) {
  while (*stdout_out_off < stdout_out->len) {
    if (g_interrupted) return false;
    struct pollfd pfd = {.fd = STDOUT_FILENO, .events = POLLOUT, .revents = 0};
    int pr = poll(&pfd, 1, -1);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) return false;
    size_t rem = stdout_out->len - *stdout_out_off;
    size_t step = rem > 4096 ? 4096 : rem;
    ssize_t w = write(STDOUT_FILENO, stdout_out->data + *stdout_out_off, step);
    if (w > 0) {
      *stdout_out_off += (size_t)w;
    } else if (w < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}

int run_stdio_coprocess(int sock_fd, const StdioConfig *cfg) {
  StdioSlot slots[STDIO_MAX_INFLIGHT];
  memset(slots, 0, sizeof(slots));
  StdioSpawn sp = {.active = false, .browse_fd = -1, .ready_r = -1};
  size_t in_flight = 0;
  int64_t next_req_id = 1;
  int64_t next_auto_id = 1;
  bool stdin_eof = false;
  bool stdin_oversized = false;
  bool daemon_dead = false;
  bool stdout_broken = false;
  bool stdout_pressured = false;
  bool session_closing = false;
  int exit_code = 0;

  Buf stdin_in;
  Buf daemon_in;
  Buf daemon_out;
  Buf stdout_out;
  buf_init(&stdin_in);
  buf_init(&daemon_in);
  buf_init(&daemon_out);
  buf_init(&stdout_out);
  size_t stdin_scan_off = 0;
  size_t daemon_scan_off = 0;
  size_t daemon_out_off = 0;
  size_t stdout_out_off = 0;

  for (;;) {
    if (g_interrupted) {
      exit_code = 130;
      break;
    }
    if (stdout_broken) {
      exit_code = 1;
      break;
    }
    if (daemon_dead) {
      if (in_flight > 0) {
        stdio_fail_all_slots(slots, &in_flight, &stdout_out, "daemon_gone", "the browse daemon disconnected");
        exit_code = 1;
      } else if (!stdin_eof && exit_code == 0) {
        exit_code = 1;
      }
      break;
    }
    if (stdin_eof && in_flight == 0 && daemon_out_off == daemon_out.len && stdout_out_off == stdout_out.len) {
      break;
    }

    if (session_closing && sock_fd >= 0 && in_flight == 0 && daemon_out_off == daemon_out.len) {
      close(sock_fd);
      sock_fd = -1;
      session_closing = false;
      daemon_in.len = 0;
      daemon_scan_off = 0;
    }

    while (!stdin_oversized && stdin_in.len > 0 && !daemon_dead) {
      char *nl = memchr(stdin_in.data + stdin_scan_off, '\n', stdin_in.len - stdin_scan_off);
      if (nl == NULL) {
        stdin_scan_off = stdin_in.len;
        break;
      }
      size_t line_len = (size_t)(nl - stdin_in.data);
      if (line_len > MAX_REQUEST_BYTES) {
        stdio_queue_err(&stdout_out, NULL, 1, "usage_error", "request line exceeds maximum size");
      } else if (!stdio_handle_input_line(
                     stdin_in.data, line_len, cfg, &sock_fd, &sp, slots, &in_flight,
                     &next_req_id, &next_auto_id, &daemon_out, &stdout_out)) {
        daemon_dead = true;
        exit_code = 1;
        break;
      }
      size_t consumed = line_len + 1;
      size_t rem = stdin_in.len - consumed;
      if (rem > 0) memmove(stdin_in.data, stdin_in.data + consumed, rem);
      stdin_in.len = rem;
      stdin_scan_off = 0;
      if (stdin_in.data) stdin_in.data[rem] = '\0';
    }
    if (sp.active && in_flight == 0 && stdin_eof) {
      stdio_spawn_reset(&sp);
    }
    if (sp.active && !stdio_spawn_step(&sp, cfg, &sock_fd, slots, &in_flight, &daemon_out, &stdout_out)) {
      daemon_dead = true;
      exit_code = 1;
    }
    if (daemon_dead) {
      if (exit_code == 0) exit_code = 1;
      continue;
    }
    if (stdin_eof && in_flight == 0 && daemon_out_off == daemon_out.len && stdout_out_off == stdout_out.len) {
      break;
    }

    struct pollfd pfds[4];
    nfds_t nfds = 0;
    int sock_idx = -1;
    int ready_idx = -1;
    int stdin_idx = -1;
    int stdout_idx = -1;

    size_t stdout_queued = stdout_out.len - stdout_out_off;
    if (!stdout_pressured && stdout_queued >= STDIO_STDOUT_HIGH_WATER) stdout_pressured = true;
    else if (stdout_pressured && stdout_queued <= STDIO_STDOUT_LOW_WATER) stdout_pressured = false;

    if (sock_fd >= 0) {
      short sev = (!stdout_pressured ? POLLIN : 0) | (daemon_out_off < daemon_out.len ? POLLOUT : 0);
      if (sev != 0) {
        sock_idx = (int)nfds;
        pfds[nfds].fd = sock_fd;
        pfds[nfds].events = sev;
        pfds[nfds].revents = 0;
        nfds++;
      }
    }
    if (sp.active && sp.ready_r >= 0) {
      ready_idx = (int)nfds;
      pfds[nfds].fd = sp.ready_r;
      pfds[nfds].events = POLLIN;
      pfds[nfds].revents = 0;
      nfds++;
    }

    bool poll_stdin = !stdin_eof && !stdout_pressured && (daemon_out.len - daemon_out_off) < MAX_REQUEST_BYTES && stdout_queued < MAX_REQUEST_BYTES;
    if (poll_stdin) {
      stdin_idx = (int)nfds;
      pfds[nfds].fd = STDIN_FILENO;
      pfds[nfds].events = POLLIN;
      pfds[nfds].revents = 0;
      nfds++;
    }

    if (stdout_out_off < stdout_out.len) {
      stdout_idx = (int)nfds;
      pfds[nfds].fd = STDOUT_FILENO;
      pfds[nfds].events = POLLOUT;
      pfds[nfds].revents = 0;
      nfds++;
    }

    if (nfds == 0 && !sp.active) break;
    int poll_timeout = -1;
    if (sp.active) {
      int64_t left = sp.deadline - now_ms();
      if (left <= 0) poll_timeout = 0;
      else poll_timeout = left < 5 ? (int)left : 5;
    }
    int pr = poll(pfds, nfds, poll_timeout);
    if (pr < 0) {
      if (errno == EINTR) continue;
      exit_code = 1;
      break;
    }

    if (ready_idx >= 0 && (pfds[ready_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
      char byte = 0;
      ssize_t rr = read(sp.ready_r, &byte, 1);
      if (!(rr < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK))) {
        sp.ready_got_r = (rr == 1 && byte == 'R');
        sp.ready_closed = true;
        close(sp.ready_r);
        sp.ready_r = -1;
      }
    }
    if (sp.active && !stdio_spawn_step(&sp, cfg, &sock_fd, slots, &in_flight, &daemon_out, &stdout_out)) {
      daemon_dead = true;
      exit_code = 1;
      continue;
    }

    if (stdout_idx >= 0 && (pfds[stdout_idx].revents & (POLLOUT | POLLERR | POLLHUP | POLLNVAL))) {
      if (pfds[stdout_idx].revents & (POLLERR | POLLHUP | POLLNVAL)) {
        stdout_broken = true;
        exit_code = 1;
        break;
      }
      size_t rem = stdout_out.len - stdout_out_off;
      size_t step = rem > 4096 ? 4096 : rem;
      ssize_t w = write(STDOUT_FILENO, stdout_out.data + stdout_out_off, step);
      if (w > 0) {
        stdout_out_off += (size_t)w;
        if (stdout_out_off == stdout_out.len) {
          stdout_out.len = 0;
          stdout_out_off = 0;
        } else if (stdout_out_off > 65536 && stdout_out_off * 2 >= stdout_out.len) {
          size_t left = stdout_out.len - stdout_out_off;
          memmove(stdout_out.data, stdout_out.data + stdout_out_off, left);
          stdout_out.len = left;
          stdout_out_off = 0;
        }
      } else if (w < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        stdout_broken = true;
        exit_code = 1;
        break;
      }
    }

    if (sock_idx >= 0 && (pfds[sock_idx].revents & POLLOUT) && daemon_out_off < daemon_out.len) {
      ssize_t w = write(sock_fd, daemon_out.data + daemon_out_off, daemon_out.len - daemon_out_off);
      if (w > 0) {
        daemon_out_off += (size_t)w;
        if (daemon_out_off == daemon_out.len) {
          daemon_out.len = 0;
          daemon_out_off = 0;
        } else if (daemon_out_off > 65536 && daemon_out_off * 2 >= daemon_out.len) {
          size_t rem = daemon_out.len - daemon_out_off;
          memmove(daemon_out.data, daemon_out.data + daemon_out_off, rem);
          daemon_out.len = rem;
          daemon_out_off = 0;
        }
      } else if (w < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        daemon_dead = true;
      }
    }

    if (sock_idx >= 0 && !stdout_pressured && (pfds[sock_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
      char rbuf[65536];
      for (;;) {
        ssize_t r = read(sock_fd, rbuf, sizeof(rbuf));
        if (r > 0) {
          buf_put(&daemon_in, rbuf, (size_t)r);
          if (daemon_in.oom) {
            stdio_fail_all_slots(slots, &in_flight, &stdout_out, "internal_error", "out of memory");
            daemon_dead = true;
            exit_code = 1;
            break;
          }
          for (;;) {
            char *nl = memchr(daemon_in.data + daemon_scan_off, '\n', daemon_in.len - daemon_scan_off);
            if (nl == NULL) {
              daemon_scan_off = daemon_in.len;
              if (daemon_in.len > MAX_RESPONSE_BYTES) {
                stdio_fail_all_slots(slots, &in_flight, &stdout_out, "answer_too_large", "the daemon's answer was too large");
                daemon_dead = true;
                exit_code = 1;
              }
              break;
            }
            size_t line_len = (size_t)(nl - daemon_in.data);
            if (line_len > MAX_RESPONSE_BYTES) {
              stdio_fail_all_slots(slots, &in_flight, &stdout_out, "answer_too_large", "the daemon's answer was too large");
              daemon_dead = true;
              exit_code = 1;
              break;
            }
            bool closed_session = false;
            int res = stdio_handle_daemon_line(daemon_in.data, line_len, slots, &in_flight, &stdout_out, &closed_session);
            if (res <= 0) {
              stdio_fail_all_slots(
                  slots, &in_flight, &stdout_out,
                  res == 0 ? "daemon_protocol_error" : "internal_error",
                  res == 0 ? "the browse daemon sent an invalid reply" : "out of memory");
              daemon_dead = true;
              exit_code = 1;
              break;
            }
            if (closed_session) session_closing = true;
            size_t consumed = line_len + 1;
            size_t rem = daemon_in.len - consumed;
            if (rem > 0) memmove(daemon_in.data, daemon_in.data + consumed, rem);
            daemon_in.len = rem;
            daemon_scan_off = 0;
            if (daemon_in.data) daemon_in.data[rem] = '\0';
            if (session_closing && in_flight == 0 && daemon_out_off == daemon_out.len) {
              close(sock_fd);
              sock_fd = -1;
              session_closing = false;
              daemon_in.len = 0;
              daemon_scan_off = 0;
              break;
            }
          }
          if (daemon_dead || sock_fd < 0) break;
          if ((stdout_out.len - stdout_out_off) >= STDIO_STDOUT_HIGH_WATER) {
            stdout_pressured = true;
            break;
          }
          continue;
        }
        if (r == 0) {
          if (in_flight == 0 && !stdin_eof && daemon_out_off == daemon_out.len) {
            close(sock_fd);
            sock_fd = -1;
            session_closing = false;
            daemon_in.len = 0;
            daemon_scan_off = 0;
            break;
          }
          daemon_dead = true;
          break;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        if (errno == EINTR) continue;
        daemon_dead = true;
        break;
      }
    }

    if (stdin_idx >= 0 && !daemon_dead && (pfds[stdin_idx].revents & POLLNVAL)) {
      stdin_eof = true;
    } else if (stdin_idx >= 0 && !daemon_dead && (pfds[stdin_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
      char sbuf[16384];
      ssize_t r = read(STDIN_FILENO, sbuf, sizeof(sbuf));
      if (r > 0) {
        if (stdin_oversized) {
          char *nl = memchr(sbuf, '\n', (size_t)r);
          if (nl != NULL) {
            stdin_oversized = false;
            stdio_queue_err(&stdout_out, NULL, 1, "usage_error", "request line exceeds maximum size");
            size_t after = (size_t)(nl - sbuf) + 1;
            if ((size_t)r > after) buf_put(&stdin_in, sbuf + after, (size_t)r - after);
          }
        } else {
          size_t prev_len = stdin_in.len;
          buf_put(&stdin_in, sbuf, (size_t)r);
          if (stdin_in.oom || (memchr(stdin_in.data + prev_len, '\n', stdin_in.len - prev_len) == NULL && stdin_in.len > MAX_REQUEST_BYTES)) {
            stdin_oversized = true;
            stdin_in.len = 0;
            stdin_scan_off = 0;
            stdin_in.oom = false;
          }
        }
      } else if (r == 0) {
        if (stdin_oversized) {
          stdin_oversized = false;
          stdio_queue_err(&stdout_out, NULL, 1, "usage_error", "request line exceeds maximum size");
        } else if (stdin_in.len > 0) {
          if (stdin_in.len > MAX_REQUEST_BYTES) {
            stdio_queue_err(&stdout_out, NULL, 1, "usage_error", "request line exceeds maximum size");
          } else if (!stdio_handle_input_line(
                         stdin_in.data, stdin_in.len, cfg, &sock_fd, &sp, slots, &in_flight,
                         &next_req_id, &next_auto_id, &daemon_out, &stdout_out)) {
            daemon_dead = true;
            exit_code = 1;
          }
          stdin_in.len = 0;
        }
        stdin_eof = true;
      } else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
        stdin_eof = true;
      }
    }
  }

  stdio_spawn_reset(&sp);
  if (exit_code != 130 && !stdout_broken && stdout_out_off < stdout_out.len) {
    if (!stdio_flush_stdout_remaining(&stdout_out, &stdout_out_off)) {
      if (g_interrupted) exit_code = 130;
      else if (exit_code == 0) exit_code = 1;
    }
  }
  if (g_interrupted) exit_code = 130;
  for (size_t i = 0; i < STDIO_MAX_INFLIGHT; i++) {
    if (slots[i].active) {
      free(slots[i].pending_wire);
      slots[i].pending_wire = NULL;
      slots[i].pending_wire_len = 0;
      free(slots[i].caller_id_json);
      slots[i].active = false;
    }
  }
  if (sock_fd >= 0) close(sock_fd);
  buf_free(&stdin_in);
  buf_free(&daemon_in);
  buf_free(&daemon_out);
  buf_free(&stdout_out);
  return exit_code;
}
