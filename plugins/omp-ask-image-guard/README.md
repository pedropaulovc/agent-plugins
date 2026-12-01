# omp-ask-image-guard plugin

![OMP Ask Image Guard plugin icon](icon.svg)

This package provides an Oh My Pi (OMP) extension that inspects pictures in `ask` tool forms before the form opens. It is published for OMP only, through the repository's `.omp-plugin/marketplace.json`, with no Claude Code, Codex, or Antigravity CLI manifest. Install it with `omp plugin install omp-ask-image-guard@agent-plugins` after `omp plugin marketplace add pedropaulovc/agent-plugins`.

The form is parsed with OMP's own HTML parser and the same root (the first `<form>`, else the whole document), so the extension sees exactly the `<img src>` and inline `<svg>` pictures the form draws.

## What it does

- **PNG and JPEG data URIs.** An `<img src="data:image/png;base64,…">` or `data:image/jpeg` picture (base64 or percent-encoded) is decoded and written to `<tmpdir>/omp-ask-images-<uid>/<sha256>.png|jpg`, and its `src` is replaced with that file's `file://` URL. The revised form is what OMP shows, runs, and persists, so the payload stays out of the session transcript. The agent receives a note asking it to reference image files by path. Malformed or empty payloads are left for OMP to report.
- **SVG.** An `ask` call with an inline `<svg>` element, an `image/svg+xml` data URI, or an `<img src>` ending in `.svg` or `.svgz` is blocked. The agent is told that SVG pictures don't render well in the terminal and to convert each one to PNG (for example with `rsvg-convert`, `resvg`, or `magick`) and reference the PNG by path.
- Remote URLs, file paths, and other formats (GIF, WebP) pass through unchanged.

- [Documentation](https://go.vza.net/agent-plugins/omp-ask-image-guard/docs)
- [Support](https://go.vza.net/agent-plugins/omp-ask-image-guard/support)
- [Privacy policy](https://go.vza.net/agent-plugins/omp-ask-image-guard/privacy)
