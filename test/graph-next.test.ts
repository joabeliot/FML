// Usage: node test/graph-next.test.ts
// Next App Router: the folder is the route.
import { nextAppPath } from "../cli/graph/extract/ts.ts";
import { finish, ok } from "./kit.ts";

const url = (p: string): string | undefined => nextAppPath(p)?.url;
ok("the root page", url("app/page.tsx") === "/");
ok("a nested page", url("app/settings/billing/page.tsx") === "/settings/billing");
ok("src/app works too", url("src/app/settings/page.tsx") === "/settings");
ok("a route group is not in the URL", url("app/(app)/tax-statements/page.tsx") === "/tax-statements");
ok("a parameter", url("app/(app)/tax-statements/[batchId]/page.tsx") === "/tax-statements/:batchId");
ok("a catch-all is one parameter", url("app/api/proxy/[...path]/route.ts") === "/api/proxy/:path");
ok("an optional catch-all", url("app/docs/[[...slug]]/page.tsx") === "/docs/:slug");
ok("a parallel slot is not in the URL", url("app/dash/@modal/page.tsx") === "/dash");
ok("a private folder is never routed", url("app/_lib/page.tsx") === undefined);
ok("route handlers are told apart from pages", nextAppPath("app/link/apply/next/route.ts")?.kind === "route" && nextAppPath("app/page.tsx")?.kind === "page");
ok("other files are not routes", url("app/layout.tsx") === undefined && url("components/page.tsx") === undefined && url("lib/approute.ts") === undefined);
finish();
