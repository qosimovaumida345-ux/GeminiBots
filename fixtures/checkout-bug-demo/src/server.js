import http from 'node:http';

const html = `<!doctype html>
<html lang="uz">
<head>
  <meta charset="utf-8" />
  <title>To'lov Formasi — Demo</title>
  <style>
    body { font-family: system-ui, sans-serif; padding: 32px; background: #f8fafc; color: #0f172a; }
    .card { max-width: 460px; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; }
    button { padding: 8px 16px; border-radius: 8px; border: 1px solid #cbd5e1; cursor: pointer; margin-right: 8px; }
    .primary { background: #1a73e8; color: #fff; border-color: #1a73e8; }
  </style>
</head>
<body>
  <div class="card">
    <h1>To'lov Formasi</h1>
    <label for="card-holder">Karta egasi</label>
    <input id="card-holder" type="text" value="Ali Valiyev" />
    <div id="confirm-dialog" role="dialog" style="margin-top: 16px; padding: 12px; border: 1px solid #cbd5e1;">
      <p id="status-msg">Buyurtma #401 tasdiqlansinmi?</p>
      <button id="cancel-btn" type="button">Bekor qilish</button>
      <button id="pay-btn" class="primary" type="button">To'lash</button>
    </div>
    <p id="orders-count">Yaratilgan buyurtmalar: 0</p>
  </div>
  <script>
    let orders = 0;
    const buggyMode = new URLSearchParams(location.search).get('fixed') !== '1';
    document.getElementById('cancel-btn').addEventListener('click', () => {
      if (buggyMode) {
        // Intentional bug before patch: cancel creates an order and changes URL!
        orders += 1;
        document.getElementById('orders-count').textContent = 'Yaratilgan buyurtmalar: ' + orders;
        history.pushState({}, '', '/orders/created-by-bug');
        return;
      }
      document.getElementById('confirm-dialog').style.display = 'none';
      document.getElementById('status-msg').textContent = 'Bekor qilindi';
    });
    document.getElementById('pay-btn').addEventListener('click', () => {
      orders += 1;
      document.getElementById('orders-count').textContent = 'Yaratilgan buyurtmalar: ' + orders;
    });
  </script>
</body>
</html>`;

export function startDemoServer(port = 0) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/checkout` });
    });
  });
}

if (process.argv[1]?.endsWith('server.js')) {
  startDemoServer(Number(process.env.PORT || 43999)).then(({ url }) => console.log('Demo listening:', url));
}
