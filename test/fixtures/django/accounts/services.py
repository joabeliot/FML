from .models import User


def find_user(email):
    return User.objects.filter(email=email).first()


def issue_token(user):
    return f"token-{user.pk}"
