#define _DARWIN_C_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* fd 3 is the already-open vault or state directory. */
static int fail(void) {
  if (errno == ENOENT) return 3;
  if (errno == ELOOP || errno == ENOTDIR) return 4;
  return 2;
}

static int open_beneath(const char *relative, int directory) {
  if (!relative[0] || relative[0] == '/' || strlen(relative) > 4096) { errno = EINVAL; return -1; }
  char *copy = strdup(relative);
  if (!copy) return -1;
  int parent = dup(3);
  if (parent < 0) { free(copy); return -1; }
  char *part = copy;
  for (;;) {
    char *slash = strchr(part, '/');
    if (slash) *slash = '\0';
    if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) { errno = EINVAL; close(parent); free(copy); return -1; }
    int flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
    if (slash || directory) flags |= O_DIRECTORY;
    int next = openat(parent, part, flags);
    if (next < 0) {
      int saved = errno;
      struct stat info;
      if (fstatat(parent, part, &info, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(info.st_mode)) saved = ELOOP;
      close(parent); free(copy); errno = saved; return -1;
    }
    close(parent);
    parent = next;
    if (!slash) break;
    part = slash + 1;
  }
  free(copy);
  return parent;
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

int main(int argc, char **argv) {
  if (argc != 4 || (strcmp(argv[1], "read") && strcmp(argv[1], "list"))) return 2;
  char *end;
  unsigned long limit = strtoul(argv[3], &end, 10);
  if (*end || !limit || limit > 16777216UL) return 2;
  int listing = !strcmp(argv[1], "list");
  int fd = open_beneath(argv[2], listing);
  if (fd < 0) return fail();
  struct stat before, after;
  if (fstat(fd, &before) || (listing ? !S_ISDIR(before.st_mode) : !S_ISREG(before.st_mode))) { close(fd); return 2; }
  if (listing) {
    DIR *dir = fdopendir(fd);
    if (!dir) { close(fd); return 2; }
    unsigned int count = 0;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(dir))) {
      if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
      if (++count > 4096 || fwrite(entry->d_name, 1, strlen(entry->d_name) + 1, stdout) != strlen(entry->d_name) + 1) { closedir(dir); return 2; }
      errno = 0;
    }
    if (errno || fstat(dirfd(dir), &after) || !same_stat(&before, &after)) { closedir(dir); return 5; }
    closedir(dir);
  } else {
    if (before.st_size < 0 || (unsigned long long)before.st_size > limit) { close(fd); return 2; }
    unsigned long total = 0;
    char buffer[8192];
    for (;;) {
      ssize_t n = read(fd, buffer, sizeof(buffer));
      if (n < 0 && errno == EINTR) continue;
      if (n < 0 || total + (unsigned long)n > limit) { close(fd); return 2; }
      if (!n) break;
      if (fwrite(buffer, 1, (size_t)n, stdout) != (size_t)n) { close(fd); return 2; }
      total += (unsigned long)n;
    }
    if (fstat(fd, &after) || !same_stat(&before, &after) || (off_t)total != after.st_size) { close(fd); return 5; }
    close(fd);
  }
  return fflush(stdout) == 0 ? 0 : 2;
}
