const { MongoClient, ObjectId } = require('mongodb');

(async () => {
  try {
    const client = new MongoClient('mongodb://localhost:27017/shayona-trace-copy');
    await client.connect();
    const db = client.db('shayona-trace-copy');
    
    // Delete old users
    await db.collection('users').deleteMany({ email: 'admin@trace.local' });
    console.log('Deleted old users');

    // Create new user with plain password (backend might handle hashing differently)
    const result = await db.collection('users').insertOne({
      name: 'Trace Admin',
      email: 'admin@trace.local',
      password: 'admin123',
      role: new ObjectId('6a157db97b06f31e23fd0eb1'),
      status: 'active',
      isDeleted: false,
      createdAt: new Date()
    });

    console.log('New user created with ID:', result.insertedId);

    await client.close();
    process.exit(0);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
})();
