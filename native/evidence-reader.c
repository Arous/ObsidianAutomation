#define _DARWIN_C_SOURCE
#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#if defined(__linux__)
#include <sys/syscall.h>
#include <linux/openat2.h>
#endif

#define MAX_ENTRIES 16384

/* fd 3 is the already-open vault or state directory. */
static int fail(void) {
  if (errno == ENOENT) return 3;
  if (errno == ELOOP || errno == ENOTDIR) return 4;
  return 2;
}

static int open_beneath(const char *relative, int directory) {
  if (!relative[0] || relative[0] == '/' || strlen(relative) > 4096) { errno = EINVAL; return -1; }
  const char *part = relative;
  while (*part) {
    const char *slash = strchr(part, '/');
    size_t length = slash ? (size_t)(slash - part) : strlen(part);
    if (!length || (length == 1 && part[0] == '.') || (length == 2 && part[0] == '.' && part[1] == '.')) { errno = EINVAL; return -1; }
    if (!slash) break;
    part = slash + 1;
    if (!*part) { errno = EINVAL; return -1; }
  }
  int flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC;
  if (directory) flags |= O_DIRECTORY;
#if defined(__APPLE__) && defined(O_RESOLVE_BENEATH) && defined(O_NOFOLLOW_ANY)
  return openat(3, relative, flags | O_RESOLVE_BENEATH | O_NOFOLLOW_ANY);
#elif defined(__linux__) && defined(SYS_openat2)
  struct open_how how = { .flags = (unsigned long long)(flags | O_NOFOLLOW), .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS };
  return (int)syscall(SYS_openat2, 3, relative, &how, sizeof(how));
#else
  errno = ENOTSUP;
  return -1;
#endif
}

static int same_stat(const struct stat *a, const struct stat *b) {
#if defined(__APPLE__)
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_size == b->st_size &&
    a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec &&
    a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
#else
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_size == b->st_size &&
    a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
    a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
#endif
}

/* Writes one bounded regular file. With a name, the bytes are framed as name NUL size NUL. */
static int emit_file(int fd, unsigned long limit, const char *name) {
  struct stat before, after;
  if (fstat(fd, &before) || !S_ISREG(before.st_mode) || before.st_size < 0 || (unsigned long long)before.st_size > limit) return 2;
  if (name && (fwrite(name, 1, strlen(name) + 1, stdout) != strlen(name) + 1 || fprintf(stdout, "%llu", (unsigned long long)before.st_size) < 0 || putchar(0) == EOF)) return 2;
  unsigned long total = 0;
  char buffer[8192];
  for (;;) {
    ssize_t n = read(fd, buffer, sizeof(buffer));
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 || total + (unsigned long)n > limit) return 2;
    if (!n) break;
    if (fwrite(buffer, 1, (size_t)n, stdout) != (size_t)n) return 2;
    total += (unsigned long)n;
  }
  return fstat(fd, &after) || !same_stat(&before, &after) || (off_t)total != after.st_size ? 5 : 0;
}

/* Reopens dir/name from fd 3, so every file gets the same beneath and no-symlink checks as "read". */
static int emit_entry(const char *dir, const char *name, unsigned long limit) {
  char relative[4097];
  int length = snprintf(relative, sizeof(relative), "%s/%s", dir, name);
  if (length < 0 || (size_t)length >= sizeof(relative)) return 2;
  int fd = open_beneath(relative, 0);
  if (fd < 0) return fail();
  int status = emit_file(fd, limit, name);
  close(fd);
  return status;
}

static int is_json(const char *name) {
  size_t length = strlen(name);
  return length > 5 && !strcmp(name + length - 5, ".json");
}

/* list DIR: every name. scan DIR: name, size and bytes of every *.json file, limit bytes each. */
static int walk(int fd, const char *relative, unsigned long limit, int scanning) {
  struct stat before, after;
  if (fstat(fd, &before) || !S_ISDIR(before.st_mode)) { close(fd); return 2; }
  DIR *dir = fdopendir(fd);
  if (!dir) { close(fd); return 2; }
  unsigned int count = 0;
  int status = 0;
  struct dirent *entry;
  errno = 0;
  while (!status && (entry = readdir(dir))) {
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
    if (++count > MAX_ENTRIES) status = 2;
    else if (!scanning) status = fwrite(entry->d_name, 1, strlen(entry->d_name) + 1, stdout) == strlen(entry->d_name) + 1 ? 0 : 2;
    else if (is_json(entry->d_name)) status = emit_entry(relative, entry->d_name, limit);
    errno = 0;
  }
  if (!status && (errno || fstat(dirfd(dir), &after) || !same_stat(&before, &after))) status = 5;
  closedir(dir);
  return status;
}

int main(int argc, char **argv) {
  if (argc != 4) return 2;
  int scanning = !strcmp(argv[1], "scan");
  int directory = scanning || !strcmp(argv[1], "list");
  if (!directory && strcmp(argv[1], "read")) return 2;
  char *end;
  unsigned long limit = strtoul(argv[3], &end, 10);
  if (*end || !limit || limit > 16777216UL) return 2;
  int fd = open_beneath(argv[2], directory);
  if (fd < 0) return fail();
  int status;
  if (directory) status = walk(fd, argv[2], limit, scanning);
  else { status = emit_file(fd, limit, NULL); close(fd); }
  return status ? status : fflush(stdout) == 0 ? 0 : 2;
}
