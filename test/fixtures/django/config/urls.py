from django.contrib import admin
from django.urls import include, path

from accounts.views import LoginView, me
from shop import views as shop_views

urlpatterns = [
    path("admin/", admin.site.urls),
    path("api/auth/login/", LoginView.as_view(), name="login"),
    path("api/auth/me/", me, name="me"),
    path("api/shop/", include("shop.urls")),
    path("health/", shop_views.health),
]
