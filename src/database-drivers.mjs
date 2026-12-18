export const DATABASE_DRIVERS = Object.freeze({
  postgresql: Object.freeze({ install: 'pg', import: 'pg' }),
  mysql: Object.freeze({ install: 'mysql2', import: 'mysql2/promise' }),
  mongodb: Object.freeze({ install: 'mongodb', import: 'mongodb' }),
  redis: Object.freeze({ install: 'redis', import: 'redis' })
});
