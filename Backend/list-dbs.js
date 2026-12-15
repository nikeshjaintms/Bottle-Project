const { MongoClient } = require('mongodb');

(async () => {
  try {
    const client = new MongoClient('mongodb://localhost:27017');
    await client.connect();
    
    const admin = client.db('admin');
    const { databases } = await admin.admin().listDatabases();
    
    console.log('Databases on MongoDB:');
    databases.forEach(db => {
      console.log(' -', db.name, '(' + db.sizeOnDisk + ' bytes)');
    });

    await client.close();
    process.exit(0);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
})();
