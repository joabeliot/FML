import 'package:flutter/material.dart';
import '../data/product_repository.dart';
import 'login_screen.dart';

class HomeScreen extends StatelessWidget {
  final ProductRepository products;

  const HomeScreen({super.key, required this.products});

  Future<int> count() async {
    final items = await products.all();
    return items.length;
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(body: PrimaryButton(label: 'Reload', onTap: () => count()));
  }
}
