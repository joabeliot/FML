from django.test import TestCase

from shop.pricing import PriceEngine, apply_discount


class PricingTests(TestCase):
    def test_discount(self):
        self.assertEqual(apply_discount(100, 10), 90)

    def test_engine_quotes(self):
        engine = PriceEngine(50)
        self.assertIsNotNone(engine)
