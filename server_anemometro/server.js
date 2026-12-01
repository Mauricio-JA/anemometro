require('dotenv').config();
const express = require('express');
const cors = require('cors');
const os = require('os');
const { Pool } = require('pg');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY;

if (!API_KEY) {
  console.warn('ADVERTENCIA: no se definio API_KEY en .env. El endpoint de escritura quedara sin proteccion.');
}

// ============================================================
//  BASE DE DATOS - PostgreSQL
// ============================================================
const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT, 10) || 5432,
  database: process.env.PGDATABASE || 'anemometro',
  user: process.env.PGUSER || 'anemometro',
  password: process.env.PGPASSWORD || 'anemometro',
});

async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS lecturas (
        id SERIAL PRIMARY KEY,
        periodo_s REAL,
        omega_rad_s REAL,
        v_real_m_s REAL,
        km_h REAL,
        temperatura_c REAL,
        humedad_pct REAL,
        presion_hpa REAL,
        recibido_en TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Migracion segura para la base ya existente: agrega las columnas si todavia no estan.
    // No borra ni toca filas existentes; las lecturas viejas quedan con estos campos en NULL.
    await client.query(`ALTER TABLE lecturas ADD COLUMN IF NOT EXISTS temperatura_c REAL`);
    await client.query(`ALTER TABLE lecturas ADD COLUMN IF NOT EXISTS humedad_pct REAL`);
    await client.query(`ALTER TABLE lecturas ADD COLUMN IF NOT EXISTS presion_hpa REAL`);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_lecturas_recibido_en ON lecturas (recibido_en)
    `);
    console.log('Tabla lecturas inicializada correctamente');
  } finally {
    client.release();
  }
}

// ============================================================
//  MIDDLEWARE
// ============================================================
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'web')));

// Express 4 no atrapa los errores de handlers async: sin esto, una falla de la base
// deja la peticion colgada o tumba el proceso. Con el wrapper llegan al manejador de errores.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function verificarApiKey(req, res, next) {
  if (!API_KEY) return next();
  const recibida = req.headers['x-api-key'];
  if (recibida !== API_KEY) {
    return res.status(401).json({ error: 'API key invalida o ausente' });
  }
  next();
}

// Para operaciones que borran datos: sin API_KEY configurada, directamente no se permiten.
function exigirApiKey(req, res, next) {
  if (!API_KEY) {
    return res.status(403).json({ error: 'Operacion deshabilitada: define API_KEY en .env para poder borrar datos' });
  }
  verificarApiKey(req, res, next);
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'web', 'dashboard_anemometro.html'));
});

// ============================================================
//  POST /api/lecturas  — el ESP32 envia una nueva lectura
// ============================================================
app.post('/api/lecturas', verificarApiKey, asyncHandler(async (req, res) => {
  const { periodo_s, omega_rad_s, v_real_m_s, km_h, temperatura_c, humedad_pct, presion_hpa } = req.body;

  const campos = { periodo_s, omega_rad_s, v_real_m_s, km_h };
  const faltante = Object.entries(campos).find(([, v]) => v === undefined);
  if (faltante) {
    return res.status(400).json({
      error: 'Faltan campos en el cuerpo de la peticion',
      campos_esperados: ['periodo_s', 'omega_rad_s', 'v_real_m_s', 'km_h'],
    });
  }

  // temperatura_c, humedad_pct y presion_hpa son opcionales: un firmware sin sensor
  // ambiental (o el actual, con BMP180, que no mide humedad) no rompe nada — quedan en NULL.
  await pool.query(
    `INSERT INTO lecturas (periodo_s, omega_rad_s, v_real_m_s, km_h, temperatura_c, humedad_pct, presion_hpa)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      periodo_s, omega_rad_s, v_real_m_s, km_h,
      temperatura_c ?? null, humedad_pct ?? null, presion_hpa ?? null,
    ]
  );
  res.status(201).json({ ok: true });
}));

// ============================================================
//  GET /api/lecturas?limit=100  — historico para un dashboard
// ============================================================
app.get('/api/lecturas', asyncHandler(async (req, res) => {
  const limite = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
  const desde = req.query.desde;
  const hasta = req.query.hasta;

  if (desde !== undefined) {
    if (isNaN(new Date(desde).getTime())) {
      return res.status(400).json({ error: 'Parametro desde invalido. Debe ser ISO 8601.' });
    }
  }
  if (hasta !== undefined) {
    if (isNaN(new Date(hasta).getTime())) {
      return res.status(400).json({ error: 'Parametro hasta invalido. Debe ser ISO 8601.' });
    }
  }

  const { rows } = await pool.query(
    'SELECT * FROM lecturas WHERE ($2::timestamptz IS NULL OR recibido_en >= $2::timestamptz) AND ($3::timestamptz IS NULL OR recibido_en <= $3::timestamptz) ORDER BY id DESC LIMIT $1',
    [limite, desde || null, hasta || null]
  );
  res.json(rows.reverse());
}));

// ============================================================
//  GET /api/lecturas/ultima  — la lectura mas reciente
// ============================================================
app.get('/api/lecturas/ultima', asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM lecturas ORDER BY id DESC LIMIT 1');
  res.json(rows[0] || {});
}));

// ============================================================
//  GET /api/lecturas/ventanas?bloques=36
//  Resumen en bloques de 10 minutos, calculado en la base.
//  Con una lectura cada 2 s, 1000 filas apenas cubren ~33 min; agregando en SQL
//  el dashboard puede pedir horas o dias de historia con una respuesta liviana.
//  Los bloques estan alineados a la hora (:00, :10, :20...) y el mas viejo siempre
//  viene completo. Las lecturas en calma (0 km/h) entran en el promedio, porque son datos reales.
// ============================================================
app.get('/api/lecturas/ventanas', asyncHandler(async (req, res) => {
  const bloques = Math.min(Math.max(parseInt(req.query.bloques, 10) || 144, 1), 1008); // 144 = 24 h, 1008 = 7 dias

  const { rows } = await pool.query(
    `SELECT
       to_timestamp(floor(extract(epoch FROM recibido_en) / 600) * 600) AS inicio,
       ROUND(AVG(km_h)::numeric, 2)::float8       AS prom_km_h,
       ROUND(AVG(v_real_m_s)::numeric, 3)::float8 AS prom_m_s,
       ROUND(MAX(km_h)::numeric, 2)::float8       AS max_km_h,
       COUNT(*)::int   AS muestras
     FROM lecturas
     WHERE recibido_en >= to_timestamp(floor(extract(epoch FROM NOW()) / 600) * 600)
                          - (($1::int - 1) * INTERVAL '10 minutes')
     GROUP BY 1
     ORDER BY 1 ASC`,
    [bloques]
  );
  res.json(rows);
}));

// ============================================================
//  DELETE /api/lecturas/limpiar  — limpia ruido: periodos imposibles (0 < periodo_s < 0.1)
//  Ojo: periodo_s = 0 NO se borra. El firmware manda 0 cuando el rotor esta quieto
//  (timeout sin pulso), y esas lecturas de calma son validas para los promedios.
// ============================================================
app.delete('/api/lecturas/limpiar', verificarApiKey, asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM lecturas WHERE periodo_s > 0 AND periodo_s < 0.1');
  res.json({ ok: true, eliminadas: rowCount });
}));

// ============================================================
//  DELETE /api/lecturas/antiguas?antes_de=2026-11-28T00:00:00-04:00
//  Borra todas las lecturas anteriores a esa fecha (ISO 8601). El parametro es obligatorio.
//  Requiere API_KEY configurada. El borrado es definitivo: conviene un pg_dump antes.
// ============================================================
app.delete('/api/lecturas/antiguas', exigirApiKey, asyncHandler(async (req, res) => {
  const antesDe = req.query.antes_de;
  if (!antesDe || isNaN(new Date(antesDe).getTime())) {
    return res.status(400).json({
      error: 'Falta el parametro antes_de o no es una fecha ISO 8601 valida',
      ejemplo: '/api/lecturas/antiguas?antes_de=2026-11-28T00:00:00-04:00',
    });
  }
  const { rowCount } = await pool.query('DELETE FROM lecturas WHERE recibido_en < $1::timestamptz', [antesDe]);
  res.json({ ok: true, eliminadas: rowCount });
}));

// ============================================================
//  GET /api/status  — salud del servicio
// ============================================================
app.get('/api/status', asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT COUNT(*) AS total FROM lecturas');
  res.json({ ok: true, total_lecturas: parseInt(rows[0].total, 10) });
}));

// ============================================================
//  MANEJO DE ERRORES (siempre al final de las rutas)
// ============================================================
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    console.error('Error en', req.method, req.originalUrl, '->', err.message);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
  res.status(status).json({ error: 'Solicitud invalida' }); // p. ej. JSON mal formado
});

// ============================================================
//  INICIAR SERVIDOR
// ============================================================
initDB()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`API del anemometro escuchando en el puerto ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Error al conectar con PostgreSQL:', err.message);
    process.exit(1);
  });
