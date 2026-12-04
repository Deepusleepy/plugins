#include "thin_internal.h"

static const char *base_name_strip_dash(const char *name) {
  const char *slash = strrchr(name, '/');
  const char *tail = slash ? slash + 1 : name;
  return tail[0] == '-' ? tail + 1 : tail;
}

static bool is_wrapper_name(const char *name) {
  static const char *const WRAPPERS[] = {
    "sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh",
    "pwsh", "env", "timeout", "gtimeout", "nohup", "nice", "xargs", "time", "sudo", "doas",
    "login", "script", "caffeinate", "stdbuf", "unbuffer", "direnv", "mise", "asdf", "rtx",
    "rtk", "chronic", "flock", "python", "python3", "uv", "sandbox-exec",
  };
  const char *base = base_name_strip_dash(name);
  if (strncasecmp(base, "ardia", 5) == 0) return true;
  for (size_t i = 0; i < sizeof(WRAPPERS) / sizeof(WRAPPERS[0]); i++) {
    if (ascii_ieq(base, WRAPPERS[i])) return true;
  }
  return false;
}

typedef struct {
  int pid;
  int ppid;
  char started[64];
  char name[PATH_MAX];
} ProcRow;

static bool read_proc_row(int pid, ProcRow *row) {
  if (pid <= 1) return false;
#if defined(__APPLE__)
  struct kinfo_proc kp;
  size_t kp_size = sizeof(kp);
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  if (sysctl(mib, 4, &kp, &kp_size, NULL, 0) != 0 || kp_size != sizeof(kp)) return false;
  time_t sec = kp.kp_proc.p_starttime.tv_sec;
  struct tm tm_val;
  if (localtime_r(&sec, &tm_val) == NULL) return false;
  static const char *const DAYS[7] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
  static const char *const MONTHS[12] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
  int wday = (tm_val.tm_wday >= 0 && tm_val.tm_wday < 7) ? tm_val.tm_wday : 0;
  int mon = (tm_val.tm_mon >= 0 && tm_val.tm_mon < 12) ? tm_val.tm_mon : 0;
  int w = snprintf(row->started, sizeof(row->started), "%s %s %2d %02d:%02d:%02d %04d",
                   DAYS[wday], MONTHS[mon], tm_val.tm_mday, tm_val.tm_hour, tm_val.tm_min, tm_val.tm_sec, tm_val.tm_year + 1900);
  if (w <= 0 || (size_t)w >= sizeof(row->started)) return false;

  int argmax = 0;
  size_t argmax_size = sizeof(argmax);
  int max_mib[2] = {CTL_KERN, KERN_ARGMAX};
  size_t arg_cap = (sysctl(max_mib, 2, &argmax, &argmax_size, NULL, 0) == 0 && argmax > 0) ? (size_t)argmax : (1024u * 1024u);
  if (arg_cap > 4u * 1024u * 1024u) arg_cap = 4u * 1024u * 1024u;
  char *arg_buf = malloc(arg_cap);
  if (!arg_buf) return false;
  size_t arg_size = arg_cap;
  int arg_mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  const char *name = NULL;
  size_t name_len = 0;
  if (sysctl(arg_mib, 3, arg_buf, &arg_size, NULL, 0) == 0) {
    if (arg_size > sizeof(int) && arg_size < arg_cap) {
      size_t off = sizeof(int);
      while (off < arg_size && arg_buf[off] != '\0') off++;
      while (off < arg_size && arg_buf[off] == '\0') off++;
      if (off < arg_size) {
        size_t len = strnlen(arg_buf + off, arg_size - off);
        if (len > 0) {
          name = arg_buf + off;
          name_len = len;
        }
      }
    }
  } else if (errno == EPERM || errno == EACCES || errno == EINVAL) {
    name = kp.kp_proc.p_comm;
    name_len = strnlen(kp.kp_proc.p_comm, sizeof(kp.kp_proc.p_comm));
  }
  if (name == NULL || name_len >= sizeof(row->name)) {
    free(arg_buf);
    return false;
  }
  memcpy(row->name, name, name_len);
  row->name[name_len] = '\0';
  free(arg_buf);
  row->pid = pid;
  row->ppid = (int)kp.kp_eproc.e_ppid;
  return true;
#else
  char p[64];
  snprintf(p, sizeof(p), "/proc/%d/stat", pid);
  int fd = open(p, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  char buf[4096];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0) return false;
  buf[n] = '\0';
  char *open_p = strchr(buf, '(');
  char *close_p = strrchr(buf, ')');
  if (!open_p || !close_p || close_p <= open_p) return false;
  if (close_p + 2 > buf + n || close_p[1] != ' ') return false;
  size_t nlen = (size_t)(close_p - open_p - 1);
  if (nlen >= sizeof(row->name)) return false;
  memcpy(row->name, open_p + 1, nlen);
  row->name[nlen] = '\0';
  char *cur = close_p + 2;
  int field = 0;
  int ppid = 0;
  char started[64] = {0};
  while (*cur && field <= 19) {
    char *sp = strchr(cur, ' ');
    size_t flen = sp ? (size_t)(sp - cur) : strlen(cur);
    if (field == 1) ppid = atoi(cur);
    else if (field == 19) {
      if (flen >= sizeof(started)) return false;
      memcpy(started, cur, flen);
      started[flen] = '\0';
    }
    if (!sp) break;
    cur = sp + 1;
    field++;
  }
  if (started[0] == '\0') return false;
  row->pid = pid;
  row->ppid = ppid;
  strcpy(row->started, started);
  return true;
#endif
}

static bool file_exists_at(const char *dir, const char *name) {
  char p[PATH_MAX];
  int w = snprintf(p, sizeof(p), "%s/%s", dir, name);
  return w > 0 && (size_t)w < sizeof(p) && access(p, F_OK) == 0;
}

static bool valid_git_dir(const char *git_dir) {
  if (!file_exists_at(git_dir, "HEAD")) return false;
  if (file_exists_at(git_dir, "commondir")) return true;
  return file_exists_at(git_dir, "objects") && file_exists_at(git_dir, "refs");
}

static bool config_has_custom(const char *cfg_path) {
  int fd = open(cfg_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return errno != ENOENT;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return true;
  }
  char buf[65536];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n < 0 || (size_t)n >= sizeof(buf) - 1) return true;
  buf[n] = '\0';
  char *line = buf;
  while (line && *line) {
    char *nl = strchr(line, '\n');
    if (nl) *nl = '\0';
    char *p = line;
    while (*p == ' ' || *p == '\t' || *p == '\r') p++;
    if (strncasecmp(p, "worktree", 8) == 0) {
      char *q = p + 8;
      while (*q == ' ' || *q == '\t') q++;
      if (*q == '=') return true;
    } else if (strncasecmp(p, "bare", 4) == 0) {
      char *q = p + 4;
      while (*q == ' ' || *q == '\t') q++;
      if (*q == '=') {
        q++;
        while (*q == ' ' || *q == '\t') q++;
        bool is_false = (strncasecmp(q, "false", 5) == 0 && !isalnum((unsigned char)q[5]) && q[5] != '_')
          || (q[0] == '0' && !isalnum((unsigned char)q[1]) && q[1] != '_')
          || (strncasecmp(q, "no", 2) == 0 && !isalnum((unsigned char)q[2]) && q[2] != '_')
          || (strncasecmp(q, "off", 3) == 0 && !isalnum((unsigned char)q[3]) && q[3] != '_');
        if (!is_false) return true;
      }
    }
    line = nl ? nl + 1 : NULL;
  }
  return false;
}

static bool has_custom_git_config(const char *git_dir) {
  char cfg[PATH_MAX];
  int w = snprintf(cfg, sizeof(cfg), "%s/config", git_dir);
  if (w <= 0 || (size_t)w >= sizeof(cfg)) return true;
  if (config_has_custom(cfg)) return true;

  char cpath[PATH_MAX];
  w = snprintf(cpath, sizeof(cpath), "%s/commondir", git_dir);
  if (w <= 0 || (size_t)w >= sizeof(cpath)) return true;
  int fd = open(cpath, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd >= 0) {
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
      close(fd);
      return true;
    }
    char rel[PATH_MAX];
    ssize_t n = read(fd, rel, sizeof(rel) - 1);
    close(fd);
    if (n <= 0 || (size_t)n >= sizeof(rel) - 1) return true;
    rel[n] = '\0';
    while (n > 0 && (rel[n - 1] == '\n' || rel[n - 1] == '\r' || rel[n - 1] == ' ' || rel[n - 1] == '\t')) rel[--n] = '\0';
    char common_dir[PATH_MAX];
    if (rel[0] == '/') {
      if (strlen(rel) >= sizeof(common_dir)) return true;
      strcpy(common_dir, rel);
    } else {
      w = snprintf(common_dir, sizeof(common_dir), "%s/%s", git_dir, rel);
      if (w <= 0 || (size_t)w >= sizeof(common_dir)) return true;
    }
    w = snprintf(cfg, sizeof(cfg), "%s/config", common_dir);
    if (w <= 0 || (size_t)w >= sizeof(cfg)) return true;
    if (config_has_custom(cfg)) return true;
  } else if (errno != ENOENT) {
    return true;
  }
  return false;
}

static bool compute_worktree_root(const char *cwd, char out[PATH_MAX]) {
  static const char *const GIT_ENV[] = {
    "GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  };
  for (size_t i = 0; i < 6; i++) {
    if (env_nonempty(GIT_ENV[i])) return false;
  }
  char real[PATH_MAX];
  if (realpath(cwd, real) == NULL) return false;
  struct stat st;
  if (lstat(real, &st) != 0) return false;
  dev_t start_dev = st.st_dev;

  const char *p = real;
  while ((p = strstr(p, "/.git")) != NULL) {
    if (p[5] == '/' || p[5] == '\0') return false;
    p += 5;
  }
  const char *cross_env = getenv("GIT_DISCOVERY_ACROSS_FILESYSTEM");
  if (!is_ascii_only(cross_env)) return false;
  static const char *const TRUTHY[] = {"1", "true", "yes", "on"};
  bool cross_fs = js_istr_trimmed(cross_env, TRUTHY, 4);

  char dir[PATH_MAX];
  strcpy(dir, real);
  for (;;) {
    if (!cross_fs) {
      if (lstat(dir, &st) != 0 || st.st_dev != start_dev) {
        strcpy(out, real);
        return true;
      }
    }
    char marker[PATH_MAX];
    int w = strcmp(dir, "/") == 0 ? snprintf(marker, sizeof(marker), "/.git") : snprintf(marker, sizeof(marker), "%s/.git", dir);
    if (w > 0 && (size_t)w < sizeof(marker) && lstat(marker, &st) == 0) {
      if (S_ISLNK(st.st_mode)) return false;
      if (S_ISDIR(st.st_mode)) {
        if (valid_git_dir(marker)) {
          if (has_custom_git_config(marker)) return false;
          strcpy(out, dir);
          return true;
        }
      } else if (S_ISREG(st.st_mode)) {
        int fd = open(marker, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        if (fd < 0) return false;
        struct stat mst;
        if (fstat(fd, &mst) != 0 || !S_ISREG(mst.st_mode)) {
          close(fd);
          return false;
        }
        char line[PATH_MAX + 32];
        ssize_t n = read(fd, line, sizeof(line) - 1);
        close(fd);
        if (n <= 0) return false;
        line[n] = '\0';
        char *nl = strpbrk(line, "\r\n");
        if (nl) *nl = '\0';
        if (strncmp(line, "gitdir:", 7) != 0) return false;
        char *target = line + 7;
        while (*target == ' ' || *target == '\t') target++;
        size_t tlen = strlen(target);
        while (tlen > 0 && (target[tlen - 1] == ' ' || target[tlen - 1] == '\t')) target[--tlen] = '\0';
        if (tlen == 0) return false;
        char resolved[PATH_MAX];
        if (target[0] == '/') {
          if (tlen >= sizeof(resolved)) return false;
          strcpy(resolved, target);
        } else {
          w = strcmp(dir, "/") == 0 ? snprintf(resolved, sizeof(resolved), "/%s", target) : snprintf(resolved, sizeof(resolved), "%s/%s", dir, target);
          if (w <= 0 || (size_t)w >= sizeof(resolved)) return false;
        }
        if (valid_git_dir(resolved) && !has_custom_git_config(resolved)) {
          strcpy(out, dir);
          return true;
        }
        return false;
      }
    }
    if (strcmp(dir, "/") == 0) {
      strcpy(out, real);
      return true;
    }
    char *slash = strrchr(dir, '/');
    if (!slash) {
      strcpy(out, real);
      return true;
    }
    if (slash == dir) dir[1] = '\0';
    else *slash = '\0';
  }
}

bool derive_auto_session(const char *cwd, char out[32]) {
  int pid = (int)getppid();
  ProcRow row;
  bool found = false;
  for (int step = 0; step < MAX_WALK && pid > 1; step++) {
    if (!read_proc_row(pid, &row)) return false;
    if (!is_wrapper_name(row.name)) {
      found = true;
      break;
    }
    if (row.ppid == pid) break;
    pid = row.ppid;
  }
  char wt[PATH_MAX];
  if (!compute_worktree_root(cwd, wt)) return false;

  static const char *const SALT_ENVS[] = {
    "CODEX_THREAD_ID",
    "CLAUDE_CODE_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "PASEO_AGENT_ID",
    "TMUX_PANE",
    "ZELLIJ_PANE_ID",
    "WEZTERM_PANE",
    "KITTY_WINDOW_ID",
    "ITERM_SESSION_ID",
    "TERM_SESSION_ID",
    "WT_SESSION",
  };
  char salt[256] = {0};
  const char *raw_salt = getenv("ARDIA_AGENT_ID");
  if (raw_salt != NULL) {
    if (!is_ascii_only(raw_salt)) return false;
    while (*raw_salt == ' ' || *raw_salt == '\t' || *raw_salt == '\n' || *raw_salt == '\r' || *raw_salt == '\v' || *raw_salt == '\f') raw_salt++;
    size_t slen = strlen(raw_salt);
    while (slen > 0 && (raw_salt[slen - 1] == ' ' || raw_salt[slen - 1] == '\t' || raw_salt[slen - 1] == '\n' || raw_salt[slen - 1] == '\r' || raw_salt[slen - 1] == '\v' || raw_salt[slen - 1] == '\f')) slen--;
    if (slen > 200) slen = 200;
    memcpy(salt, raw_salt, slen);
    salt[slen] = '\0';
  }
  if (salt[0] == '\0') {
    for (size_t i = 0; i < sizeof(SALT_ENVS) / sizeof(SALT_ENVS[0]); i++) {
      const char *val = getenv(SALT_ENVS[i]);
      if (val == NULL) continue;
      if (!is_ascii_only(val)) return false;
      while (*val == ' ' || *val == '\t' || *val == '\n' || *val == '\r' || *val == '\v' || *val == '\f') val++;
      size_t vlen = strlen(val);
      while (vlen > 0 && (val[vlen - 1] == ' ' || val[vlen - 1] == '\t' || val[vlen - 1] == '\n' || val[vlen - 1] == '\r' || val[vlen - 1] == '\v' || val[vlen - 1] == '\f')) vlen--;
      if (vlen == 0) continue;
      if (vlen > 200) vlen = 200;
      snprintf(salt, sizeof(salt), "%s=%.*s", SALT_ENVS[i], (int)vlen, val);
      break;
    }
  }

  Buf seed;
  buf_init(&seed);
  if (found) {
    char pid_str[32];
    snprintf(pid_str, sizeof(pid_str), "%d", row.pid);
    buf_puts(&seed, pid_str);
    buf_putc(&seed, '\0');
    buf_puts(&seed, row.started);
    buf_putc(&seed, '\0');
    buf_puts(&seed, base_name_strip_dash(row.name));
    buf_putc(&seed, '\0');
  }
  buf_puts(&seed, wt);
  if (salt[0] != '\0') {
    buf_putc(&seed, '\0');
    buf_puts(&seed, salt);
  }
  if (seed.oom) {
    buf_free(&seed);
    return false;
  }
  char hex[65];
  sha256_hex((const uint8_t *)seed.data, seed.len, hex);
  buf_free(&seed);
  snprintf(out, 32, "a-%.10s", hex);
  return true;
}

static bool normalize_abs_path(const char *raw, char out[PATH_MAX]) {
  char expanded[PATH_MAX];
  if (raw[0] == '~') {
    if (raw[1] != '/' && raw[1] != '\0') return false;
    const char *home = env_nonempty("HOME");
    if (!home) return false;
    int w = snprintf(expanded, sizeof(expanded), "%s%s", home, raw + 1);
    if (w <= 0 || (size_t)w >= sizeof(expanded)) return false;
  } else {
    if (strlen(raw) >= sizeof(expanded)) return false;
    strcpy(expanded, raw);
  }
  if (expanded[0] != '/') return false;
  size_t len = strlen(expanded);
  while (len > 1 && expanded[len - 1] == '/') expanded[--len] = '\0';
  if (strstr(expanded, "//") != NULL || strstr(expanded, "/./") != NULL || strstr(expanded, "/../") != NULL) return false;
  if (len >= 2 && strcmp(expanded + len - 2, "/.") == 0) return false;
  if (len >= 3 && strcmp(expanded + len - 3, "/..") == 0) return false;
  strcpy(out, expanded);
  return true;
}

bool resolve_installed_dir(char out[PATH_MAX]) {
  char raw[PATH_MAX];
#if defined(__APPLE__)
  const char *home = env_nonempty("HOME");
  if (!home) return false;
  int w = snprintf(raw, sizeof(raw), "%s/Library/Application Support/com.ardia.browser", home);
#else
  const char *cfg = env_nonempty("ARDIA_CONFIG_HOME");
  int w;
  if (cfg) {
    w = snprintf(raw, sizeof(raw), "%s/ardia", cfg);
  } else {
    const char *xdg = env_nonempty("XDG_CONFIG_HOME");
    if (xdg) {
      w = snprintf(raw, sizeof(raw), "%s/ardia", xdg);
    } else {
      const char *home = env_nonempty("HOME");
      if (!home) return false;
      w = snprintf(raw, sizeof(raw), "%s/.config/ardia", home);
    }
  }
#endif
  if (w <= 0 || (size_t)w >= sizeof(raw)) return false;
  return normalize_abs_path(raw, out);
}

bool resolve_data_root(const char *flag_dir, char out[PATH_MAX]) {
  const char *raw = (flag_dir && flag_dir[0]) ? flag_dir : env_nonempty("ARDIA_DATA_DIR");
  if (raw == NULL) return resolve_installed_dir(out);
  return normalize_abs_path(raw, out);
}
