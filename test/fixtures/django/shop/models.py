from django.db import models

from accounts.models import User


class TimeStamped(models.Model):
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        abstract = True


class Product(TimeStamped):
    name = models.CharField(max_length=100)
    price_cents = models.IntegerField()

    def price(self):
        return self.price_cents / 100


class Order(TimeStamped):
    user = models.ForeignKey(User, on_delete=models.CASCADE)
    product = models.ForeignKey("shop.Product", on_delete=models.PROTECT)
    quantity = models.IntegerField(default=1)

    def total(self):
        return self.product.price() * self.quantity
