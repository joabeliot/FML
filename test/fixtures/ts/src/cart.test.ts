import { Cart } from "./cart.ts";

describe("Cart", () => {
  it("totals in cents", () => {
    const cart = new Cart();
    cart.add({ name: "tea", price: 2.5 });
    expect(cart.total()).toBe(250);
  });
});

declare function describe(name: string, fn: () => void): void;
declare function it(name: string, fn: () => void): void;
declare function expect(v: unknown): { toBe(x: unknown): void };
