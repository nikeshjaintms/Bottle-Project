const mongoose = require('mongoose');
const { MongoClient } = require('mongodb');

(async () => {
  try {
    const client = new MongoClient('mongodb://localhost:27017/shayona-trace-copy');
    await client.connect();
    const db = client.db('shayona-trace-copy');
    
    const users = await db.collection('users').find({}).toArray();
    console.log('All users in database:');
    users.forEach(user => {
      console.log('Email:', user.email, '| ID:', user._id, '| Status:', user.status);
    });

    await client.close();
    process.exit(0);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
})();
