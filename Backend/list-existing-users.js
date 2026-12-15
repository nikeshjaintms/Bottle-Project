const { MongoClient } = require('mongodb');

(async () => {
  try {
    const client = new MongoClient('mongodb://localhost:27017/shayona-trace-copy');
    await client.connect();
    const db = client.db('shayona-trace-copy');
    
    const users = await db.collection('users').find({}).limit(5).toArray();
    console.log('Users in database:');
    users.forEach((user, i) => {
      console.log(`\n[${i}] Email: ${user.email}`);
      console.log('   Password (first 50 chars):', user.password ? user.password.substring(0, 50) : 'N/A');
      console.log('   Status:', user.status);
      console.log('   ID:', user._id);
    });

    if (users.length === 0) {
      console.log('No users found');
    }

    await client.close();
    process.exit(0);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
})();
