from rest_framework.decorators import api_view
from rest_framework.response import Response
from rest_framework.views import APIView

from . import services
from .models import User


class LoginView(APIView):
    def post(self, request):
        user = services.find_user(request.data["email"])
        if user is None:
            return Response(status=401)
        return Response({"token": services.issue_token(user)})


@api_view(["GET"])
def me(request):
    user = User.objects.get(pk=request.user.pk)
    return Response({"name": user.display_name()})
