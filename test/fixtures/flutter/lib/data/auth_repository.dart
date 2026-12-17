import 'package:mini_app/core/api_endpoints.dart';
import 'api_client.dart';

abstract class AuthRepository {
  Future<String> login(String email);
}

class AuthRepositoryImpl implements AuthRepository {
  final ApiClient _client;

  AuthRepositoryImpl(this._client);

  @override
  Future<String> login(String email) async {
    final res = await _client.post(ApiEndpoints.login, body: {'email': email});
    return _tokenOf(res);
  }

  String _tokenOf(Map<String, dynamic> res) => res['token'] as String;
}
