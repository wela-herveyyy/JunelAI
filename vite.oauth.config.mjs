import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  root: "public/oauth-app",
  base: "/oauth/frappe/app/",
  build: {
    outDir: "../../public/oauth-app/dist",
    emptyOutDir: true,
  },
});
