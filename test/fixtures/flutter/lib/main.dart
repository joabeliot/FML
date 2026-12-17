import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'core/api_endpoints.dart';
import 'data/api_client.dart';
import 'data/auth_repository.dart';
import 'data/product_repository.dart';
import 'screens/home_screen.dart';
import 'screens/login_screen.dart';

final _client = ApiClient();

final router = GoRouter(
  initialLocation: AppRoutes.login,
  routes: [
    GoRoute(
      path: AppRoutes.login,
      name: 'login',
      builder: (context, state) => LoginScreen(auth: AuthRepositoryImpl(_client)),
    ),
    GoRoute(
      path: '/home',
      builder: (context, state) {
        return HomeScreen(products: ProductRepository(_client));
      },
      routes: [
        GoRoute(path: 'details/:id', builder: (context, state) => const Placeholder()),
      ],
    ),
  ],
);

void main() {
  runApp(MaterialApp.router(routerConfig: router));
}
