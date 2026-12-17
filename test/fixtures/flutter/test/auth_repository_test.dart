import 'package:flutter_test/flutter_test.dart';
import 'package:mini_app/data/api_client.dart';
import 'package:mini_app/data/auth_repository.dart';

void main() {
  group('AuthRepository', () {
    test('login returns the token', () async {
      final repo = AuthRepositoryImpl(ApiClient());
      expect(await repo.login('a@b.c'), isNotNull);
    });
  });
}
