import 'api_client.dart';

class ProductRepository {
  final ApiClient client;

  ProductRepository(this.client);

  Future<List<dynamic>> all() async {
    final res = await client.get('/api/shop/products/');
    return res['results'] as List<dynamic>;
  }

  Future<Map<String, dynamic>> one(int id) async {
    return client.get('/api/shop/products/$id/');
  }
}
