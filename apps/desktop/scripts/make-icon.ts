import { mkdirSync, writeFileSync } from "node:fs";
import { drawBadge, encodePng, LEVEL_COLORS } from "../src/ui/icons.ts";

/** Writes build/icon.png (256 px), the app and installer icon electron-builder turns into icon.ico. */
mkdirSync(new URL("../build/", import.meta.url), { recursive: true });
writeFileSync(new URL("../build/icon.png", import.meta.url), encodePng(drawBadge(256, LEVEL_COLORS.idle), 256, 256));
