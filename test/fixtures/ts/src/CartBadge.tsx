import { Cart } from "./cart";

export function Badge({ text }: { text: string }) {
  return <span>{text}</span>;
}

export function CartBadge({ cart }: { cart: Cart }) {
  return <Badge text={cart.label()} />;
}
