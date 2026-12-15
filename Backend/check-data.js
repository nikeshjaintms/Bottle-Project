const { MongoClient, ObjectId } = require('mongodb');

(async () => {
  try {
    const client = new MongoClient('mongodb://localhost:27017/shayona-trace-copy');
    await client.connect();
    const db = client.db('shayona-trace-copy');
    
    console.log('Collections:', await db.listCollections().toArray().then(c => c.map(x => x.name)));

    const printingCount = await db.collection('printingplans').countDocuments();
    const lacquerCount = await db.collection('lacquerplans').countDocuments();
    
    console.log('Printing plans count:', printingCount);
    console.log('Lacquer plans count:', lacquerCount);

    if (printingCount > 0) {
      const printing = await db.collection('printingplans').findOne({ _id: new ObjectId('6b20d26702196a1a6d47913b') });
      console.log('Printing row 6b20d26702196a1a6d47913b exists:', !!printing);
      if (!printing) {
        console.log('Sample printing row:', await db.collection('printingplans').findOne());
      }
    }

    if (lacquerCount > 0) {
      const lacquer = await db.collection('lacquerplans').findOne({ _id: new ObjectId('6b20d26702196a1a6d479135') });
      console.log('Lacquer row 6b20d26702196a1a6d479135 exists:', !!lacquer);
      if (!lacquer) {
        console.log('Sample lacquer row:', await db.collection('lacquerplans').findOne());
      }
    }

    await client.close();
    process.exit(0);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
})();
