/**
 * The bundled `announcements/` folder, read at build time: a note or a feature
 * added there lands in the next build with no code change. See
 * announcements/README.md for the format and model.ts for the rules.
 */
import { splitEntries } from "./model";

const files = import.meta.glob("../../../announcements/**/*.json", { eager: true, import: "default" });

export const catalog = splitEntries(files);
