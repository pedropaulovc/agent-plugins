# Privacy policy: omp-ask-image-guard

## What the extension processes

This is an Oh My Pi extension, activated through the `omp.extensions` entry in the package's `package.json`. It listens only for `tool_call` events of the `ask` tool and reads the form's `html` argument.

## Storage and data destinations

PNG and JPEG pictures embedded as data URIs are decoded and written to `omp-ask-images-<uid>/` under the operating system's temporary directory, named by a hash of their content. On POSIX systems the directory is created readable only by the current user (`0700`), files are written `0600`, and the extension refuses to use a directory owned by another account or open to other users. The extension does not delete these files; the operating system's temporary-file cleanup applies. The revised form, with `file://` URLs in place of the embedded data, is stored in the OMP session according to the host's own session-storage behavior. The extension makes no network request and reads no credentials.
