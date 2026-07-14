import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { initializeApp } from 'firebase/app';
import { 
  getFirestore, 
  collection, 
  onSnapshot, 
  query, 
  where, 
  doc, 
  getDoc, 
  getDocs,
  limit
} from 'firebase/firestore';
import webpush from 'web-push';

// Load environment variables
dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;
const SERVER_START_TIME = Date.now();

// Firebase Configuration (Same as React app)
const firebaseConfig = {
  projectId: "teak-hybrid-02t1j",
  appId: "1:1026952161371:web:6e4e230d260670e59fb77e",
  apiKey: "AIzaSyCHDhb2n8a0N7QCO4x-Hnq446nKx-reK5E",
  authDomain: "teak-hybrid-02t1j.firebaseapp.com",
  storageBucket: "teak-hybrid-02t1j.firebasestorage.app",
  messagingSenderId: "1026952161371"
};

const databaseId = "ai-studio-e37991e6-0eca-4d15-bd33-1ee8533ffbfc";

// Initialize Firebase
const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp, databaseId);

// Configure Web Push VAPID Keys
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
const vapidSubject = process.env.VAPID_SUBJECT || 'mailto:samir.kayem@gmail.com';

if (vapidPublicKey && vapidPrivateKey) {
  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  console.log('✅ Web Push VAPID configured successfully.');
} else {
  console.warn('⚠️ WARNING: VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are missing in .env! Push notifications will fail.');
}

/**
 * Send push notification to a specific user
 * @param {string} userId - ID of the user to receive the notification
 * @param {object} payload - Notification payload { title, body, url, badgeCount }
 */
async function sendNotificationToUser(userId, payload) {
  try {
    const userDocRef = doc(db, 'users', userId);
    const userSnap = await getDoc(userDocRef);
    
    if (!userSnap.exists()) {
      console.log(`User ${userId} does not exist.`);
      return;
    }
    
    const userData = userSnap.data();
    const subscriptions = userData.pushSubscriptions || [];
    
    if (subscriptions.length === 0) {
      console.log(`User ${userId} has no active push subscriptions.`);
      return;
    }
    
    console.log(`Sending notification to user ${userId} (${subscriptions.length} devices)...`);
    
    const notificationPayload = JSON.stringify(payload);
    
    // Send to all registered subscriptions for this user
    const sendPromises = subscriptions.map((sub) => {
      return webpush.sendNotification(sub, notificationPayload).catch((err) => {
        console.error(`Failed to send notification to one device of user ${userId}:`, err.message);
        // Clean up expired or invalid subscriptions if needed (e.g. status 410 or 404)
        if (err.statusCode === 410 || err.statusCode === 404) {
          // Subscription expired/unsubscribed
          console.log(`Subscription is expired/invalid (Status: ${err.statusCode}). Recommended to clean up.`);
        }
      });
    });
    
    await Promise.all(sendPromises);
  } catch (error) {
    console.error(`Error in sendNotificationToUser for ${userId}:`, error);
  }
}

/**
 * Send notification to all users with a specific role (e.g., 'driver')
 * @param {string} role - The user role ('driver' / 'rider' / 'admin')
 * @param {object} payload - Notification payload { title, body, url, badgeCount }
 */
async function sendNotificationToRole(role, payload) {
  try {
    const q = query(collection(db, 'users'), where('role', '==', role));
    const snapshot = await getDocs(q);
    
    const sendPromises = [];
    snapshot.forEach((docSnap) => {
      const userData = docSnap.data();
      const subscriptions = userData.pushSubscriptions || [];
      if (subscriptions.length > 0) {
        sendPromises.push(sendNotificationToUser(docSnap.id, payload));
      }
    });
    
    await Promise.all(sendPromises);
  } catch (error) {
    console.error(`Error in sendNotificationToRole for ${role}:`, error);
  }
}

// In-memory tracker to detect when the assigned driver of a ride changes (sequential routing)
const activeRidesDrivers = new Map();

// ==========================================
// 1. Real-time Listener: Rides Collection
// ==========================================
console.log('📡 Starting real-time Firestore listener for rides...');
onSnapshot(collection(db, 'rides'), (snapshot) => {
  snapshot.docChanges().forEach(async (change) => {
    const ride = change.doc.data();
    const rideId = change.doc.id;
    
    // Ignore old documents from previous runs
    if (!ride.createdAt || ride.createdAt < SERVER_START_TIME) {
      return;
    }
    
    // Avoid double processing on initial fetch
    const documentAgeMs = Date.now() - ride.createdAt;
    if (documentAgeMs > 60000) { // Older than 1 minute
      return;
    }

    if (change.type === 'added') {
      // Store the initial assigned driver
      if (ride.currentDriverId) {
        activeRidesDrivers.set(rideId, ride.currentDriverId);
      }

      // 🚕 Ride requested! Send notification ONLY to the current assigned closest driver
      if (ride.status === 'requested' && ride.currentDriverId) {
        console.log(`🚕 New Ride Requested: ${rideId}. Notifying the closest driver: ${ride.currentDriverId}`);
        await sendNotificationToUser(ride.currentDriverId, {
          title: '🚕 طلب توصيل جديد لك (أنت الأقرب)!',
          body: `من: ${ride.pickup?.address || 'موقع الراكب'} 📍\nإلى: ${ride.dropoff?.address || 'الوجهة'} 🏁`,
          url: `/`,
          badgeCount: 1
        });
      }
    } else if (change.type === 'modified') {
      // Check if the current assigned driver has changed (meaning the previous driver rejected, and it is routed to the next closest)
      const previousDriverId = activeRidesDrivers.get(rideId);
      
      if (ride.currentDriverId) {
        activeRidesDrivers.set(rideId, ride.currentDriverId);
      } else {
        activeRidesDrivers.delete(rideId);
      }

      // If status is still 'requested', and currentDriverId has updated to a new driver
      if (
        ride.status === 'requested' && 
        ride.currentDriverId && 
        ride.currentDriverId !== previousDriverId
      ) {
        console.log(`🚕 Ride ${rideId} rerouted. Next closest driver: ${ride.currentDriverId}. Notifying them.`);
        await sendNotificationToUser(ride.currentDriverId, {
          title: '🚕 طلب توصيل جديد تم تحويله إليك!',
          body: `أنت السائق الأقرب الآن! من: ${ride.pickup?.address || 'موقع الراكب'} 📍\nإلى: ${ride.dropoff?.address || 'الوجهة'} 🏁`,
          url: `/`,
          badgeCount: 1
        });
      }

      // 💬 Status update: Offer made by driver
      if (ride.status === 'offered' && ride.passengerId) {
        console.log(`💬 Ride Offered: ${rideId}. Notifying passenger ${ride.passengerId}.`);
        await sendNotificationToUser(ride.passengerId, {
          title: '💬 عرض سعر جديد لتوصيلتك!',
          body: `الكابتن ${ride.driverName} عرض سعراً: ${ride.priceLbp || 'تفضل بالتحقق'}. اضغط للمشاهدة 🚕`,
          url: `/`,
          badgeCount: 1
        });
      }
      
      // ✅ Status update: Offer accepted by rider
      if (ride.status === 'accepted' && ride.driverId) {
        console.log(`✅ Ride Accepted: ${rideId}. Notifying driver ${ride.driverId}.`);
        await sendNotificationToUser(ride.driverId, {
          title: '✅ تم قبول عرض السعر الخاص بك!',
          body: `الراكب ${ride.passengerName} بانتظارك! الرجاء التوجه إلى موقع الركوب 🚕`,
          url: `/`,
          badgeCount: 1
        });
      }
    }
  });
});

// ==========================================
// 2. Real-time Listener: Messages Collection
// ==========================================
console.log('💬 Starting real-time Firestore listener for chat messages...');
onSnapshot(collection(db, 'messages'), (snapshot) => {
  snapshot.docChanges().forEach(async (change) => {
    const msg = change.doc.data();
    
    // Ignore old messages
    if (!msg.createdAt || msg.createdAt < SERVER_START_TIME) {
      return;
    }
    
    const documentAgeMs = Date.now() - msg.createdAt;
    if (documentAgeMs > 30000) { // Older than 30 seconds
      return;
    }

    if (change.type === 'added') {
      // Avoid notifying ourselves
      const rideId = msg.rideId;
      if (!rideId) return;

      console.log(`💬 New chat message in ride ${rideId} from ${msg.senderName}.`);

      // Fetch the ride document to know who is the other participant
      try {
        const rideRef = doc(db, 'rides', rideId);
        const rideSnap = await getDoc(rideRef);
        
        if (rideSnap.exists()) {
          const ride = rideSnap.data();
          const senderId = msg.senderId;
          
          // Determine who is the recipient
          let recipientId = null;
          if (senderId === ride.passengerId) {
            recipientId = ride.driverId; // Passenger sent message -> recipient is Driver
          } else if (senderId === ride.driverId) {
            recipientId = ride.passengerId; // Driver sent message -> recipient is Passenger
          }
          
          if (recipientId) {
            await sendNotificationToUser(recipientId, {
              title: `💬 رسالة جديدة من ${msg.senderName}`,
              body: msg.text,
              url: `/`,
              badgeCount: 1
            });
          }
        }
      } catch (err) {
        console.error(`Error resolving ride chat for message notification:`, err);
      }
    }
  });
});

// ==========================================
// HTTP Server Endpoints (For health check & testing)
// ==========================================

// Base route for testing
app.get('/', (req, res) => {
  res.json({ 
    status: 'online', 
    message: 'Wasselny Push Notification Server is running successfully 🚕🚀',
    uptime: `${Math.floor((Date.now() - SERVER_START_TIME) / 1000)} seconds`
  });
});

// Health check endpoint for Render
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// Manual broadcast endpoint (Useful for admin panel tests)
app.post('/api/send-test', async (req, res) => {
  const { userId, title, body, url } = req.body;
  if (!userId || !title || !body) {
    return res.status(400).json({ error: 'Missing userId, title, or body' });
  }

  try {
    await sendNotificationToUser(userId, {
      title,
      body,
      url: url || '/',
      badgeCount: 1
    });
    res.json({ success: true, message: `Notification sent to user ${userId}` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Start listening
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Server listening on port ${PORT}`);
});
