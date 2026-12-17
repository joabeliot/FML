def apply_discount(total, percent):
    return total * (100 - percent) / 100


class PriceEngine:
    def __init__(self, percent):
        self.percent = percent

    def quote(self, order):
        return apply_discount(order.total(), self.percent)
