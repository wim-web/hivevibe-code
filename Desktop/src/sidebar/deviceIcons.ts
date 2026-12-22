import { House, Laptop, Monitor, Server, Star } from "lucide-react";

export const deviceIcons = {
  laptop: [Laptop, "Laptop", "ノートPC"],
  monitor: [Monitor, "Monitor", "モニター"],
  house: [House, "Home", "自宅"],
  server: [Server, "Server", "サーバー"],
  star: [Star, "Star", "星"],
  none: [null, "None", "なし"],
} as const;
