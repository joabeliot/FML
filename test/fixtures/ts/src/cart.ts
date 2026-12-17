import { format, toCents } from "./money.ts";

export interface Line {
  name: string;
  price: number;
}

export class Cart {
  private lines: Line[] = [];

  add(line: Line): void {
    this.lines.push(line);
  }

  total(): number {
    return this.lines.reduce((sum, l) => sum + toCents(l.price), 0);
  }

  label(): string {
    return format(this.total());
  }
}

export class GiftCart extends Cart {
  label(): string {
    return `gift ${super.label()}`;
  }
}
