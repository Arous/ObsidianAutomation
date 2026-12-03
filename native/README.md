# Evidence reader

Build locally with `npm run build:evidence-helper`. The executable is `native/evidence-reader`; it is not committed. Pin its SHA-256 independently in the consumer's trusted runtime manifest, and supply that digest as `--expected-helper-sha256` with each `note evidence` request. Missing, unsupported, or digest-mismatched helpers fail closed. Rebuilding can change the digest; update the pinned manifest only after review.

The helper receives an already-open root directory on file descriptor 3. It walks relative components with `openat` and `O_NOFOLLOW`, reads bounded regular files, and enumerates bounded directories. It does not reopen a root by pathname. Evidence is metadata, not disclosure authority; `observed_transition` does not establish exclusive history or classification provenance.

The executable is verified before and after each pathname-based process launch. This is not atomic with execution: protect the installed executable and its ancestor directories from untrusted same-user modification. A malicious same-user writer can also alter journal and note contents, or detach and reattach ancestors between checks; no snapshot proves an atomic attachment of every path component. Use only trusted cooperative writers and independently revalidate evidence in the consumer.
