# Development and publishing

For contributors and maintainers.

## Develop and validate

```bash
npm ci --ignore-scripts
pi -e ./index.ts
npm run check
dbus-run-session -- xvfb-run -a npm test
npm pack --dry-run
```

The test wrapper requires `dbus-run-session`, `xvfb-run`, and `xauth`. Tests make no model requests.

## Publishing

Package: `@kvidzibo/pi-context`. The initial public release is **0.3.0**.

One-time bootstrap after review: run `npm login` and `npm publish --ignore-scripts` for the first release. In npm package settings, add a GitHub Actions trusted publisher: owner **kvidzibo**, repository **pi-context**, workflow **publish.yml**, no environment. Allow direct `npm publish`. CI uses OIDC, not an npm token secret.

Later releases bump `package.json` and `package-lock.json` together in a PR. Every push to `main` runs tests on Node 22.19 and 24, then publishes new stable versions publicly with provenance. Versions already on npm, or still being processed by it, are skipped; registry lookup failures stop publishing. No release tag is needed. Pull requests run the same checks without publishing.
