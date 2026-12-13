// The frame every workspace gets in the Community edition: Studio's own Shell.
//
// The app layout imports "@edition/EditionShell". tsconfig.json resolves "@edition/*" to components/enterprise/* first
// and to this folder when that one is absent, which is how the Community edition is built: without the `enterprise`
// folders. Each name the rest of Studio imports through "@edition/" needs a file here (tests/edition-boundary.test.ts).
export { default } from "@/components/Shell";
