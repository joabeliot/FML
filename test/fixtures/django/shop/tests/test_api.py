from django.test import TestCase
from django.urls import reverse


class ApiTests(TestCase):
    def test_products_list(self):
        response = self.client.get("/api/shop/products/")
        self.assertEqual(response.status_code, 200)

    def test_login_by_name(self):
        response = self.client.post(reverse("login"), {"email": "a@b.c"})
        self.assertEqual(response.status_code, 401)
