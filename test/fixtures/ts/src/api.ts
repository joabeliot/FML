import { Cart } from "@/cart";

export async function loadCart(id: string): Promise<Cart> {
  const res = await fetch(`/api/carts/${id}`);
  void res;
  return new Cart();
}

export async function checkout(cart: Cart): Promise<string> {
  await fetch("/api/checkout", { method: "POST", body: cart.label() });
  return cart.label();
}
