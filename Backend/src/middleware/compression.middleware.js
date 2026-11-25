const zlib = require('zlib');

/**
 * Lightweight native gzip compression middleware for Express
 * Compresses response bodies > 1KB when client supports gzip
 */
exports.gzipCompression = (req, res, next) => {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (!acceptEncoding.includes('gzip')) {
    return next();
  }

  const originalSend = res.send;
  res.send = function (body) {
    if ((typeof body === 'string' || Buffer.isBuffer(body)) && !res.getHeader('Content-Encoding')) {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (buffer.length > 1024) {
        zlib.gzip(buffer, (err, gzipped) => {
          if (err || !gzipped) {
            return originalSend.call(this, body);
          }
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Length', gzipped.length);
          return originalSend.call(this, gzipped);
        });
        return;
      }
    }
    return originalSend.call(this, body);
  };
  next();
};
