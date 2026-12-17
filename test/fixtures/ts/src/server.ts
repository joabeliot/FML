import { checkout, loadCart } from "./api.js";

interface App {
  get(path: string, handler: (req: unknown) => unknown): void;
  post(path: string, handler: (req: unknown) => unknown): void;
}

async function showCart(req: unknown): Promise<unknown> {
  return loadCart(String(req));
}

export function mount(app: App): void {
  app.get("/api/carts/:id", showCart);
  app.post("/api/checkout", async (req) => checkout(await loadCart(String(req))));
}
