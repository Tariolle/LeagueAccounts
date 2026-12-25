import { defineConfig } from "vite";

// Tauri expects a fixed dev port and serves the built files from ../dist.
export default defineConfig({
  root: "ui",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // Relative to `root`, unlike the build input below.
  optimizeDeps: { entries: ["index.html", "companion.html"] },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    // The main window, and the switch panel under the League client's quit dialog.
    rolldownOptions: { input: ["ui/index.html", "ui/companion.html"] },
  },
});
