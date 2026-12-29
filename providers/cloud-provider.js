const { SIGN_IN_TTL_MS } = require('../services/oauth-signin.js');

class CloudProvider {
    constructor(id, name, options = {}) {
        this.id = id;
        this.name = name;
        this.options = options;
        // The sign-in started by startAuth() and not answered yet (CL-010).
        this._signIn = null;
        this.signInTtlMs = SIGN_IN_TTL_MS;
    }

    hasPendingSignIn() {
        return !!this._signIn && Date.now() <= this._signIn.expiresAt;
    }

    pendingSignInExpiresAt() {
        return this._signIn ? this._signIn.expiresAt : null;
    }

    // Возвращает массив файлов/папок в папке folderId
    async listFiles(folderId = 'root') {
        throw new Error('listFiles not implemented');
    }

    // Скачивание файла
    async download(fileId) {
        throw new Error('download not implemented');
    }

    // Загрузка файла
    async upload(folderId, file) {
        throw new Error('upload not implemented');
    }

    // Возвращает статус подключения { connected: boolean, providerId }
    async status() {
        throw new Error('status not implemented');
    }

    // Начать OAuth-потік, вернуть URL для авторизации
    async startAuth() {
        throw new Error('startAuth not implemented');
    }

    // Завершить auth, принять код/токен и сохранить
    async completeAuth(params) {
        throw new Error('completeAuth not implemented');
    }

    // Отсоединить аккаунт
    async disconnect() {
        throw new Error('disconnect not implemented');
    }
}

module.exports = { CloudProvider };
