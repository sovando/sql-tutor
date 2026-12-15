<?php
/*
 * sql-tutor-test.php: TEMPORARY connection test for SQL-Tutor hosted on GitHub Pages.
 * Copy this file into XAMPP's htdocs folder (Windows: C:\xampp\htdocs).
 * It answers only the SQL-Tutor test page at https://sovando.github.io, only on this
 * computer, and only runs SELECT VERSION(). It never runs SQL that someone sends it.
 */

const ALLOWED_ORIGINS = ['https://sovando.github.io'];
const DB_HOST = '127.0.0.1';
const DB_PORT = 3306;
const DB_USER = 'root';
const DB_PASS = '';   // XAMPP's default root password is empty

// Only this computer may use this file (XAMPP's htdocs can be reachable from the network).
$remote = $_SERVER['REMOTE_ADDR'] ?? '';
if (!in_array($remote, ['127.0.0.1', '::1'], true)) {
    http_response_code(403);
    exit('Only this computer may use this file.');
}

$origin  = $_SERVER['HTTP_ORIGIN'] ?? '';
$allowed = in_array($origin, ALLOWED_ORIGINS, true);
$method  = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($allowed) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Vary: Origin');
    header('Access-Control-Allow-Methods: POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type');
    header('Access-Control-Allow-Private-Network: true'); // for browsers that still ask the older way
    header('Access-Control-Max-Age: 600');
}

// The browser's "may I?" request (CORS preflight) before the real one.
if ($method === 'OPTIONS') {
    http_response_code($allowed ? 204 : 403);
    exit;
}

// Opened directly in a browser on this computer (no Origin): show that the file is in place.
if ($origin === '' && $method === 'GET') {
    header('Content-Type: text/plain; charset=utf-8');
    echo "sql-tutor-test.php is installed correctly and Apache is running.\n";
    echo "Now open https://sovando.github.io/sql-tutor/test/ and click Run test.\n";
    exit;
}

header('Content-Type: application/json; charset=utf-8');

if (!$allowed) {
    http_response_code(403);
    echo json_encode(['ok' => false, 'step' => 'origin', 'error' => 'This page is not allowed to use this file: ' . $origin]);
    exit;
}

$result = ['ok' => false, 'php' => PHP_VERSION, 'origin' => $origin];
try {
    $pdo = new PDO('mysql:host=' . DB_HOST . ';port=' . DB_PORT, DB_USER, DB_PASS, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_TIMEOUT => 5,
    ]);
    $result['mariadb'] = $pdo->query('SELECT VERSION()')->fetchColumn();
    $result['ok'] = true;
} catch (Throwable $e) {
    $result['step']  = 'mariadb';
    $result['error'] = $e->getMessage();
}
echo json_encode($result);
