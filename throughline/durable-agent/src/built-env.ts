// Imported first by main.ts. A built program has no coding-agent package folder on disk, and the coding agent reads its
// package.json as it loads and names its README, docs and examples from that folder (config.ts, getPackageDir). Its
// documented override, PI_PACKAGE_DIR, points it at the copies of those files Ship Warden ships beside the program.

import { BUILD, packageFilesDir } from "./shipped.ts";

if (BUILD !== undefined) process.env.PI_PACKAGE_DIR = packageFilesDir("pi", () => "");
