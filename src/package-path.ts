import { sep } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

// Bundle docs and linked restorations must survive a different Pi install root.
export const piDir = "${PI_PACKAGE}";
export const portableDocs = (text: string) => text.replaceAll(getPackageDir() + sep, piDir + "/");
export const expandDocs = (text: string) => text.replaceAll(piDir + "/", () => getPackageDir() + sep);
