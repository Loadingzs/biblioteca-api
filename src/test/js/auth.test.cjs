const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../../main/resources/static');
const shared = fs.readFileSync(path.join(root, 'js/scripts.js'), 'utf8');

function browser(status = 200, token = 'token-de-teste', role = 'ADMIN') {
  const storage = new Map([['token', token], ['userEmail', 'teste@example.com'], ['userRole', role]]);
  if (!token) storage.delete('token');
  const redirects = [];
  const requests = [];
  const classes = [];
  const context = vm.createContext({
    Headers, console, setTimeout, clearTimeout,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    window: { location: { pathname: '/livros.html', replace: target => redirects.push(target) } },
    document: {
      addEventListener() {},
      querySelectorAll: () => [],
      body: { classList: { add: name => classes.push(name) } },
    },
    fetch: async (url, options) => {
      requests.push({url, options});
      return { status, ok: status === 200 };
    },
  });
  vm.runInContext(shared, context);
  return {context, storage, requests, redirects, classes};
}

test('anexa Bearer e preserva cabeçalhos da chamada', async () => {
  const state = browser();
  await vm.runInContext("fetchWithAuth('/api/livros', {method:'POST', headers:{'X-Test':'ok'}, body:'{}'})", state.context);
  assert.equal(state.requests[0].options.headers.get('Authorization'), 'Bearer token-de-teste');
  assert.equal(state.requests[0].options.headers.get('X-Test'), 'ok');
  assert.equal(state.requests[0].options.headers.get('Content-Type'), 'application/json');
});

test('sem token volta ao login sem consultar a API', async () => {
  const state = browser(200, null);
  await assert.rejects(vm.runInContext("fetchWithAuth('/api/livros')", state.context), /Autenticação necessária/);
  assert.deepEqual(state.redirects, ['login.html']);
  assert.equal(state.requests.length, 0);
});

test('401 remove a sessão e pede novo login', async () => {
  const state = browser(401);
  await assert.rejects(vm.runInContext("fetchWithAuth('/api/livros')", state.context), /sessão expirou/);
  assert.equal(state.storage.size, 0);
  assert.deepEqual(state.redirects, ['login.html']);
});

test('403 mantém a sessão e informa falta de permissão', async () => {
  const state = browser(403);
  await assert.rejects(vm.runInContext("fetchWithAuth('/api/usuarios')", state.context), /restrito/);
  assert.equal(state.storage.get('token'), 'token-de-teste');
  assert.equal(state.redirects.length, 0);
});

test('leitor recebe catálogo sem controles administrativos', () => {
  const state = browser(200, 'token', 'USER');
  assert.equal(vm.runInContext('checkAuth()', state.context), true);
  assert.deepEqual(state.classes, ['read-only']);
  state.context.window.location.pathname = '/usuarios.html';
  assert.equal(vm.runInContext('checkAuth()', state.context), false);
  assert.deepEqual(state.redirects, ['livros.html']);
});

test('texto de usuário é escapado antes de entrar nas tabelas HTML', () => {
  const state = browser();
  assert.equal(vm.runInContext(`escapeHtml('<img src=x onerror="alert(1)">')`, state.context),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
});

for (const file of fs.readdirSync(root).filter(name => name.endsWith('.html'))) {
  test('scripts válidos e sem declarações globais conflitantes: ' + file, () => {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    const code = scripts.map(([, attrs, inline]) => attrs.includes('js/scripts.js') ? shared : inline).join('\n');
    assert.doesNotThrow(() => new vm.Script(code, {filename:file}));
  });
}


function paginaEmprestimos({ result = true, status = 200, confirmado = true,
                            jsonInvalido = false, offline = false } = {}) {
  const state = browser(status);
  state.toasts = [];
  state.refreshes = 0;
  state.elementos = {
    selectUsuario: { value: '7' },
    selectLivro: { value: '9' },
    dataPrevista: { value: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10) },
    modalEmprestimo: { style: { display: 'flex' } },
  };
  state.context.document.getElementById = id => state.elementos[id] ?? null;
  state.context.console = { log() {}, warn() {}, error() {} };
  state.context.fetch = async (url, options) => {
    state.requests.push({ url, options });
    if (offline) throw new Error('Falha sintética de rede');
    return {
      status,
      ok: status >= 200 && status < 300,
      async json() {
        if (jsonInvalido) throw new SyntaxError('JSON sintético inválido');
        return result;
      },
    };
  };
  const html = fs.readFileSync(path.join(root, 'emprestimos.html'), 'utf8');
  const inline = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .map(([, , code]) => code).join('\n');
  vm.runInContext(inline, state.context);
  state.context.showToast = (type, title, message) => state.toasts.push({ type, title, message });
  state.context.showConfirm = async () => confirmado;
  state.context.carregarDados = () => { state.refreshes++; };
  return state;
}

test('empréstimo recusado pela API mantém formulário aberto e não anuncia sucesso', async () => {
  const state = paginaEmprestimos({ result: false });
  await vm.runInContext('realizarEmprestimo()', state.context);
  assert.equal(state.requests.length, 1);
  assert.equal(state.toasts.length, 1);
  assert.equal(state.toasts[0].type, 'error');
  assert.match(state.toasts[0].message, /Não foi possível realizar/);
  assert.equal(state.elementos.modalEmprestimo.style.display, 'flex');
  assert.equal(state.refreshes, 0);
});

test('devolução recusada pela API não anuncia sucesso nem atualiza a lista', async () => {
  const state = paginaEmprestimos({ result: false });
  await vm.runInContext('registrarDevolucao(31)', state.context);
  assert.equal(state.toasts.length, 1);
  assert.equal(state.toasts[0].type, 'error');
  assert.match(state.toasts[0].message, /Não foi possível registrar/);
  assert.equal(state.refreshes, 0);
});

test('empréstimo confirmado mantém payload, token, fechamento e atualização da lista', async () => {
  const state = paginaEmprestimos();
  await vm.runInContext('realizarEmprestimo()', state.context);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].url, '/api/emprestimos');
  assert.equal(state.requests[0].options.method, 'POST');
  assert.equal(state.requests[0].options.headers.get('Authorization'), 'Bearer token-de-teste');
  const body = JSON.parse(state.requests[0].options.body);
  assert.equal(body.usuarioId, 7);
  assert.equal(body.livroId, 9);
  assert.ok(body.dias > 0);
  assert.equal(state.toasts[0].type, 'success');
  assert.equal(state.elementos.modalEmprestimo.style.display, 'none');
  assert.equal(state.refreshes, 1);
});

test('devolução confirmada mantém endpoint, token e atualização da lista', async () => {
  const state = paginaEmprestimos();
  await vm.runInContext('registrarDevolucao(31)', state.context);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].url, '/api/emprestimos/devolucao/31');
  assert.equal(state.requests[0].options.method, 'PUT');
  assert.equal(state.requests[0].options.headers.get('Authorization'), 'Bearer token-de-teste');
  assert.equal(state.toasts[0].type, 'success');
  assert.equal(state.refreshes, 1);
});

test('erro HTTP não é tratado como sucesso mesmo com corpo verdadeiro', async () => {
  for (const operation of ['realizarEmprestimo()', 'registrarDevolucao(31)']) {
    const state = paginaEmprestimos({ status: 500, result: true });
    await vm.runInContext(operation, state.context);
    assert.equal(state.toasts[0].type, 'error');
    assert.equal(state.refreshes, 0);
    assert.equal(state.elementos.modalEmprestimo.style.display, 'flex');
  }
});

test('resposta JSON inválida não fecha formulário nem anuncia sucesso', async () => {
  for (const operation of ['realizarEmprestimo()', 'registrarDevolucao(31)']) {
    const state = paginaEmprestimos({ jsonInvalido: true });
    await vm.runInContext(operation, state.context);
    assert.equal(state.toasts[0].type, 'error');
    assert.equal(state.refreshes, 0);
    assert.equal(state.elementos.modalEmprestimo.style.display, 'flex');
  }
});

test('cancelar a confirmação de devolução não consulta a API', async () => {
  const state = paginaEmprestimos({ confirmado: false });
  await vm.runInContext('registrarDevolucao(31)', state.context);
  assert.equal(state.requests.length, 0);
  assert.equal(state.toasts.length, 0);
  assert.equal(state.refreshes, 0);
});

test('campos ausentes continuam bloqueando empréstimo antes da API', async () => {
  const state = paginaEmprestimos();
  state.elementos.selectLivro.value = '';
  await vm.runInContext('realizarEmprestimo()', state.context);
  assert.equal(state.requests.length, 0);
  assert.equal(state.toasts[0].type, 'error');
  assert.equal(state.elementos.modalEmprestimo.style.display, 'flex');
});

test('somente booleano true confirma a operação, sem aceitar valores truthy', async () => {
  for (const result of [null, 'true', 'false', {}, []]) {
    for (const operation of ['realizarEmprestimo()', 'registrarDevolucao(31)']) {
      const state = paginaEmprestimos({ result });
      await vm.runInContext(operation, state.context);
      assert.equal(state.toasts[0].type, 'error');
      assert.equal(state.refreshes, 0);
      assert.equal(state.elementos.modalEmprestimo.style.display, 'flex');
    }
  }
});

test('falha de rede não anuncia sucesso nem descarta dados do formulário', async () => {
  for (const operation of ['realizarEmprestimo()', 'registrarDevolucao(31)']) {
    const state = paginaEmprestimos({ offline: true });
    await vm.runInContext(operation, state.context);
    assert.equal(state.toasts[0].type, 'error');
    assert.equal(state.refreshes, 0);
    assert.equal(state.elementos.modalEmprestimo.style.display, 'flex');
  }
});
