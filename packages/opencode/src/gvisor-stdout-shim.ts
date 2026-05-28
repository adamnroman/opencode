// gVisor pwritev → ESPIPE workaround.
//
// Bun's compiled stdout fast path issues pwritev(fd, iov, count, offset=0)
// before falling back to writev when the fd is a pipe/PTY. On real Linux,
// pwritev on a non-seekable fd returns ESPIPE per POSIX, which Bun recognizes
// and retries with writev. gVisor (runsc) returns EINVAL instead of ESPIPE
// for that case (https://github.com/google/gvisor — pwrite on non-seekable fds
// returns EINVAL), so Bun's fallback never fires and every render frame is
// silently dropped. The TUI never paints.
//
// Confirmed via strace inside a gVisor pod running opencode under tmux:
//   pwritev(1, [{iov_base="\\033[?2031h\\033]10;?\\007\\033]11;?\\007...", iov_len=154}], 1, 0)
//     = -1 EINVAL (Invalid argument)
// Identical setup under runc returns ESPIPE and Bun retries successfully.
//
// Workaround: override process.stdout.write (and process.stderr.write for
// good measure) with a wrapper that uses fs.writeSync(2). Empirically
// fs.writeSync issues plain write(2) (not pwritev), so the EINVAL/ESPIPE
// distinction doesn't apply.
//
// This shim is no-op for non-TTY stdout and short-circuits to the original
// when the workaround isn't needed (other platforms / non-gVisor environments
// pay only the cost of one isTTY check).

import * as fs from "fs"

function shimWritable(stream: NodeJS.WriteStream, fd: 1 | 2): void {
  if (!stream || typeof stream.write !== "function") return
  if (!(stream as { isTTY?: boolean }).isTTY) return

  const orig = stream.write.bind(stream)

  ;(stream as { write: NodeJS.WriteStream["write"] }).write = function shimmedWrite(
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error) => void),
    callback?: (err?: Error) => void,
  ): boolean {
    // Resolve overloaded `encoding` arg: it may be the callback when called as
    // .write(chunk, cb).
    const cb = typeof encoding === "function" ? encoding : callback
    const enc: BufferEncoding =
      typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8"

    let buf: Buffer
    if (typeof chunk === "string") {
      buf = Buffer.from(chunk, enc)
    } else if (Buffer.isBuffer(chunk)) {
      buf = chunk
    } else if (chunk instanceof Uint8Array) {
      buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    } else {
      // Fall back to the original for shapes we don't understand (e.g.
      // an internal Bun chunk type). Strictly better than dropping data.
      return orig(chunk as never, encoding as never, callback as never)
    }

    let written = 0
    try {
      while (written < buf.length) {
        const n = fs.writeSync(fd, buf, written, buf.length - written)
        if (n <= 0) break
        written += n
      }
    } catch (err) {
      // If the direct write path itself errors, fall back to the original
      // implementation rather than swallowing the data. The original may
      // surface the error in a way the rest of the program expects.
      return orig(chunk as never, encoding as never, callback as never)
    }

    if (typeof cb === "function") {
      // The original .write contract is to call cb on next tick when the
      // write was synchronously committed.
      queueMicrotask(() => cb())
    }
    return true
  }
}

shimWritable(process.stdout, 1)
shimWritable(process.stderr, 2)
