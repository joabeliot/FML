from django.http import JsonResponse
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from . import models
from .pricing import PriceEngine
from .serializers import OrderSerializer, ProductSerializer


def health(request):
    return JsonResponse({"ok": True})


class ProductViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = models.Product.objects.all()
    serializer_class = ProductSerializer


class OrderViewSet(viewsets.ModelViewSet):
    serializer_class = OrderSerializer

    def get_queryset(self):
        return models.Order.objects.filter(user=self.request.user)

    @action(detail=True, methods=["post"], url_path="quote")
    def quote(self, request, pk=None):
        engine = PriceEngine(10)
        order = self.get_object()
        return Response({"total": engine.quote(order), "label": self.label(order)})

    def label(self, order):
        return f"order {order.pk}"
