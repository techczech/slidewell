# Stop shipping packages the app does not need (2026-12-25)

- Unsigned Mac build of the same code (0.4.0-alpha.24): 462 MB before, 340 MB after. `node_modules` 170 to 22 MB; `out` 3 to 30 MB.
- `onnxruntime-web` and `@app-patterns/*` are devDependencies now (versions unchanged). Moving the `@app-patterns` packages also drops `lucide-react` and `react`, which could arrive through their peer dependencies.
- Picture search needs three ONNX Runtime Web files: `ort.webgpu.min.js` and the `asyncify` runtime (`.mjs`, `.wasm`) that it names. `electron-embed-host.ts` imports them with `?asset`, so the build copies them into `out/main/chunks`, and serves only those three names. When updating onnxruntime-web, check which runtime `ort.webgpu.min.js` names.
- Licence texts of bundled packages: `third-party-licences.txt` in `out/main` and `out/renderer`, written by `bundledLicences()` (from WriteFlex). onnxruntime-web's npm package has no licence file, so only its name and "MIT" are listed.
- Guard: `scripts/check-shipped-packages.cjs`, electron-builder's `afterPack` hook, fails the packaged build if `node_modules` holds a package that main and preload never load.
- Checked in the hidden packaged app, before and after: smoke, settings and picture-search specs pass with the same search results.
- `e2e/update-notices.mjs` fails against a packaged build, before and after alike.
