import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
export default defineConfig({
  integrations: [
    starlight({
      title: "FleetIQ Docs",
      customCss: ["./src/styles/theme.css"],
      sidebar: [
        { label: "Overview", link: "/" },
        { label: "API Reference", link: "/api/" },
        { label: "Architecture", link: "/architecture/" },
        { label: "Runbook", link: "/runbook/" },
        { label: "PR previews", link: "/previews/" },
      ],
    }),
  ],
});
