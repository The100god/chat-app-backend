// backend/utils/socketManager.js
const mongoose = require("mongoose");
const {
  handleFriendRequestSocket,
} = require("../controllers/friendController");
const User = require("../models/User");
const Message = require("../models/Message");
const Chat = require("../models/Chat");
// const { sendMessages } = require("../controllers/messageController");
const { SendGroupMessageToDb } = require("../controllers/groupController");
const Group = require("../models/Group");
const GroupMessage = require("../models/GroupMessage");
const { sendPushNotification } = require("./webPushHelper");
const { recordSocketActivity } = require("./activityLoggerService");
const { isGameAllowed, isActivityAllowed, getPublicConfigData, isFeatureEnabled } = require("./configGuard");
const { registerCardSocketHandlers } = require("./cardSocketHandler");
const {
  applyGamificationLevelToRoom,
  finalizeGameMatch,
  getSocketUserId,
  validateFriendship,
  createRoom,
  joinRoom,
  leaveRoom,
  closeRoom,
  switchGame,
  updateRoomState,
  getRoom,
  getRoomForUser,
  getRejoinableRoomsForUser,
  handleDisconnect: handleTogetherDisconnect,
  makeTicTacToeMove,
  restartTicTacToeGame,
  startTicTacToeGame,
  addTicTacToeComment,
  addRoomComment,
  swapTicTacToeFirstPlayer,
  submitRPSChoice,
  nextRPSRound,
  restartRPSGame,
  makeConnect4Move,
  startConnect4Game,
  swapConnect4FirstPlayer,
  restartConnect4Game,
  flipMemoryCard,
  resetMemoryFlippedCards,
  swapMemoryFirstPlayer,
  startMemoryGame,
  restartMemoryGame,
  addDrawingElement,
  clearDrawingBoard,
  switchDrawingMode,
  submitSecretDrawing,
  resetSecretMindMatch,
  submitMindMatchChoice,
  resetMindMatch,
  submitQuizAnswer,
  swapQuizFirstPlayer,
  startQuizGame,
  submitCustomQuizQuestion,
  restartQuizGame,
  startCatchPartnerGame,
  swapCatchPartnerFirstRole,
  moveCatchPartnerPlayer,
  nextCatchPartnerRound,
  restartCatchPartnerGame,
  swapMatchDrawFirstTurn,
  startMatchDrawGame,
  playMatchDrawCard,
  drawMatchDrawCard,
  passMatchDrawTurn,
  restartMatchDrawGame,
  getMatchDrawPrivateState,
  pauseRoomGame,
  resumeRoomGame,
  setSwitchingGame,
  submitActivityAnswer,
  nextActivityPrompt,
  selectTruthOrDare,
  submitTruthOrDareQuestion,
  submitTruthOrDareAnswer,
  switchActivityCategory,
  switchActivity,
  updateWatchState,
  updateMusicState,
} = require("./togetherRoomManager");
const users = new Map(); // userId -> socket.id
const userSockets = new Map(); // userId -> Set<socket.id>
const onlineUsers = new Set(); // Set of online userIds
const groups = new Map(); // groupId -> { members, admins, chatName }
const disconnectTimers = new Map(); // userId -> setTimeout ID

const initializeSocket = (io) => {
  io.on("connection", (socket) => {
    // Register Match & Draw / Card Games real-time handlers
    registerCardSocketHandlers(io, socket, { users });

    // Auto-register user if userId was provided in handshake auth or query
    const handshakeUserId = socket.handshake.auth?.userId || socket.handshake.query?.userId;
    if (handshakeUserId) {
      const hIdStr = String(handshakeUserId);
      // Enforce suspension check on handshake
      User.findById(hIdStr)
        .select("isSuspended suspendedReason")
        .lean()
        .then((u) => {
          if (u && u.isSuspended) {
            socket.emit("auth:force_logout", {
              reason: "ACCOUNT_SUSPENDED",
              message: u.suspendedReason || "Your account has been suspended by an administrator.",
            });
            socket.disconnect(true);
            return;
          }
          socket.userId = hIdStr;
          socket.join(hIdStr);
          users.set(hIdStr, socket.id);
          onlineUsers.add(hIdStr);

          if (!userSockets.has(hIdStr)) {
            userSockets.set(hIdStr, new Set());
          }
          userSockets.get(hIdStr).add(socket.id);

          if (disconnectTimers.has(hIdStr)) {
            clearTimeout(disconnectTimers.get(hIdStr));
            disconnectTimers.delete(hIdStr);
          }

          Group.find({ groupMember: hIdStr })
            .select("_id")
            .then((userGroups) => {
              userGroups.forEach((g) => {
                socket.join(g._id.toString());
              });
            })
            .catch((err) => console.error("Error auto-joining user groups on handshake:", err));

          io.emit("getOnlineUsers", Array.from(onlineUsers));
          io.emit("onlineUsers", Array.from(onlineUsers));
          io.emit("userOnline", hIdStr);
          io.emit("userOnline", { userId: hIdStr });

          recordSocketActivity({
            socket,
            action: "socket.connected",
            outcome: "success",
            metadata: { userId: hIdStr },
          }).catch(() => {});
        })
        .catch(() => {});
    }

    socket.on("join", (userId) => {
      if (!userId) return;
      const uIdStr = String(userId);
      socket.join(uIdStr);

      // If socket already has a userId and joins another room/chatId
      if (socket.userId && socket.userId !== uIdStr) {
        return;
      }

      socket.userId = uIdStr;
      recordSocketActivity({
        socket,
        action: "socket.join",
        outcome: "success",
        metadata: { userId: uIdStr },
      }).catch(() => {});
      users.set(uIdStr, socket.id);
      onlineUsers.add(uIdStr);

      if (!userSockets.has(uIdStr)) {
        userSockets.set(uIdStr, new Set());
      }
      userSockets.get(uIdStr).add(socket.id);

      if (disconnectTimers.has(uIdStr)) {
        clearTimeout(disconnectTimers.get(uIdStr));
        disconnectTimers.delete(uIdStr);
      }

      Group.find({ groupMember: uIdStr })
        .select("_id")
        .then((userGroups) => {
          userGroups.forEach((g) => {
            socket.join(g._id.toString());
          });
        })
        .catch((err) => console.error("Error auto-joining user groups on join:", err));

      // Re-join active Together socket channel if user was in a room
      const activeRoom = getRoomForUser(userId);
      if (activeRoom) {
        socket.join(`together:${activeRoom.roomId}`);
      }

      // Broadcast online status to all connected clients
      io.emit("getOnlineUsers", Array.from(onlineUsers));
      io.emit("onlineUsers", Array.from(onlineUsers));
      io.emit("userOnline", uIdStr);
      io.emit("userOnline", { userId: uIdStr });
    });

    socket.on("joinChat", (chatId) => {
      if (chatId) {
        socket.join(String(chatId));
      }
    });

    socket.on("getOnlineUsers", () => {
      socket.emit("getOnlineUsers", Array.from(onlineUsers));
    });

    // socket.on("markMessagesAsRead", async ({ chatId, userId, friendId }) => {
    //   try {
    //     await Message.updateMany(
    //       { chatId, receiver: userId, sender: friendId, isRead: false },
    //       { $set: { isRead: true } }
    //     );

    //     // Count remaining unread from the same sender (should be 0)
    //     const unreadCount = await Message.countDocuments({
    //       sender: friendId,
    //       receiver: userId,
    //       isRead: false,
    //     });

    //     const receiverSocket = users.get(userId);
    //     if (receiverSocket) {
    //       io.to(receiverSocket).emit("unreadMessageCountUpdated", {
    //         friendId,
    //         count: unreadCount,
    //       });
    //     }
    //   } catch (err) {
    //     console.error("❌ Error in markMessagesAsRead:", err.message);
    //   }
    // });

    socket.on("getFriendListWithUnseen", async ({ userId }) => {
      try {
        if (!userId) return;
        const uObjectId = mongoose.Types.ObjectId.isValid(userId)
          ? new mongoose.Types.ObjectId(userId)
          : userId;

        const receiver = await User.findById(userId).populate(
          "friends",
          "username name profilePic"
        );
        if (!receiver) return;

        const friendMap = new Map();
        if (Array.isArray(receiver.friends)) {
          receiver.friends.forEach((friend) => {
            if (friend && friend._id) {
              friendMap.set(friend._id.toString(), friend);
            }
          });
        }

        // Also check if there are 1-on-1 chats with other users
        try {
          const chats = await Chat.find({
            members: uObjectId,
            isGroupChat: { $ne: true },
          }).populate("members", "username name profilePic");

          for (const chat of chats) {
            if (Array.isArray(chat.members)) {
              for (const m of chat.members) {
                if (m && m._id && m._id.toString() !== userId.toString()) {
                  if (!friendMap.has(m._id.toString())) {
                    friendMap.set(m._id.toString(), m);
                  }
                }
              }
            }
          }
        } catch (chatErr) {
          console.error("Error populating chats in getFriendListWithUnseen:", chatErr);
        }

        const allFriendsList = Array.from(friendMap.values());
        const friendDetails = await Promise.all(
          allFriendsList.map(async (friend) => {
            const fObjectId = mongoose.Types.ObjectId.isValid(friend._id)
              ? new mongoose.Types.ObjectId(friend._id)
              : friend._id;

            const unreadMessagesCount = await Message.countDocuments({
              sender: fObjectId,
              receiver: uObjectId,
              isRead: false,
              deletedFor: { $nin: [uObjectId, userId.toString()] },
              $or: [
                { expiresAt: null },
                { expiresAt: { $exists: false } },
                { expiresAt: { $gt: new Date() } },
              ],
            });
            return {
              friendId: friend._id.toString(),
              username: friend.username,
              name: friend.name,
              profilePic: friend.profilePic,
              unreadMessagesCount,
            };
          })
        );

        socket.emit("friendsUpdated", friendDetails);
      } catch (error) {
        console.error("❌ Error in getFriendListWithUnseen:", error.message);
        socket.emit("friendsUpdated", []);
      }
    });

    socket.on(
      "handleFriendRequest",
      async ({ senderId, receiverId, status }) => {
        try {
          await handleFriendRequestSocket({
            senderId,
            receiverId,
            status,
            io,
            users,
          });

          const senderSocket = users.get(senderId);
          const receiverSocket = users.get(receiverId);
          if (senderSocket) {
            if (status === "accepted") {
              io.to(senderSocket).emit("friendRequestAccepted", { receiverId });
              // console.log(`🤝 Friend request accepted by ${receiverId}`);
            } else {
              io.to(senderSocket).emit("friendRequestDenied", { receiverId });
              console.error(`🚫 Friend request denied by ${receiverId}`);
            }
          }

          // Notify receiver (updated friend list)
          if (receiverSocket && status === "accepted") {
            const receiver = await User.findById(receiverId).populate(
              "friends",
              "username name profilePic"
            );
            const friendDetails = await Promise.all(
              receiver.friends.map(async (friend) => {
                const unreadMessagesCount = await Message.countDocuments({
                  sender: friend._id,
                  receiver: receiverId,
                  isRead: false,
                  deletedFor: { $ne: receiverId },
                  $or: [
                    { expiresAt: null },
                    { expiresAt: { $exists: false } },
                    { expiresAt: { $gt: new Date() } },
                  ],
                });
                return {
                  friendId: friend._id,
                  username: friend.username,
                  name: friend.name,
                  profilePic: friend.profilePic,
                  unreadMessagesCount,
                };
              })
            );

            io.to(receiverSocket).emit("friendsUpdated", friendDetails);
          }
        } catch (err) {
          console.error("Error handling friend request:", err.message);
          socket.emit("error", { message: err.message });
        }
      }
    );
    socket.on("typing", ({ receiverId, userId }) => {
      io.to(receiverId).emit("typing", userId);
    });
    socket.on("stopTyping", ({ receiverId, userId }) => {
      io.to(receiverId).emit("stopTyping", userId);
    });

    socket.on("groupTyping", ({ groupId, userId, senderName }) => {
      if (!groupId || !userId) return;
      socket.to(String(groupId)).emit("groupTyping", {
        groupId: String(groupId),
        userId: String(userId),
        senderName: senderName || null,
      });
    });
    socket.on("groupStopTyping", ({ groupId, userId }) => {
      if (!groupId || !userId) return;
      socket.to(String(groupId)).emit("groupStopTyping", {
        groupId: String(groupId),
        userId: String(userId),
      });
    });

    socket.on("messagesRead", async ({ chatId, readerId, senderId }) => {
      // Step 1: Find unread messages that have a disappearDuration set
      const unreadMessages = await Message.find({
        chatId: chatId,
        sender: senderId,
        receiver: readerId,
        isRead: false,
      });

      // Step 2: Mark all as read, and set expiresAt for messages with a disappearDuration
      const now = new Date();
      const bulkOps = unreadMessages.map((msg) => {
        const update = { isRead: true };
        if (msg.disappearDuration && msg.disappearDuration > 0) {
          update.expiresAt = new Date(now.getTime() + msg.disappearDuration * 3600000);
        }
        return {
          updateOne: {
            filter: { _id: msg._id },
            update: { $set: update },
          },
        };
      });

      if (bulkOps.length > 0) {
        await Message.bulkWrite(bulkOps);
      }

      // Step 3: Fetch updated messages to emit with expiresAt included
      const updatedMessages = await Message.find({
        chatId,
        $or: [
          { expiresAt: null },
          { expiresAt: { $exists: false } },
          { expiresAt: { $gt: new Date() } },
        ],
      }).populate("sender", "_id username name profilePic");

      const ackPayload = {
        chatId: chatId ? chatId.toString() : undefined,
        readerId: readerId ? readerId.toString() : undefined,
        senderId: senderId ? senderId.toString() : undefined,
        updatedMessages,
      };

      if (chatId) {
        io.to(chatId.toString()).emit("messagesReadAck", ackPayload);
      }
      if (senderId) {
        io.to(senderId.toString()).emit("messagesReadAck", ackPayload);
      }
      if (readerId) {
        io.to(readerId.toString()).emit("messagesReadAck", ackPayload);
        io.to(readerId.toString()).emit("update_unseen_count", {
          friendId: senderId,
          count: 0,
        });
        io.to(readerId.toString()).emit("unreadMessageCountUpdated", {
          friendId: senderId,
          count: 0,
        });
      }
    });

    socket.on(
      "sendMessage",
      async ({ chatId, senderId, content, receiverId }) => {
        try {
          let sId = typeof senderId === 'object' ? senderId?._id?.toString() : senderId?.toString();
          let targetReceiverId = receiverId
            ? (typeof receiverId === 'object' ? receiverId?._id?.toString() : receiverId?.toString())
            : null;

          if (!targetReceiverId && chatId) {
            const chat = await Chat.findById(chatId);
            if (chat && chat.members) {
              const otherMember = chat.members.find(
                (m) => m.toString() !== sId
              );
              if (otherMember) {
                targetReceiverId = otherMember.toString();
              }
            }
          }

          if (!targetReceiverId || !sId) return;

          let sObjectId, rObjectId;
          try {
            sObjectId = new mongoose.Types.ObjectId(sId);
            rObjectId = new mongoose.Types.ObjectId(targetReceiverId);
          } catch (e) {
            sObjectId = sId;
            rObjectId = targetReceiverId;
          }

          const unreadCount = await Message.countDocuments({
            sender: { $in: [sObjectId, sId] },
            receiver: { $in: [rObjectId, targetReceiverId] },
            isRead: false,
            deletedFor: { $nin: [rObjectId, targetReceiverId] },
            $or: [
              { expiresAt: null },
              { expiresAt: { $exists: false } },
              { expiresAt: { $gt: new Date() } },
            ],
          });

          io.to(targetReceiverId).emit("unreadMessageCountUpdated", {
            friendId: sId,
            count: unreadCount,
          });
          io.to(targetReceiverId).emit("update_unseen_count", {
            friendId: sId,
            count: unreadCount,
          });
        } catch (error) {
          console.error("Error in socket sendMessage unread count:", error);
        }
      }
    );

    // read unseen message — also set expiresAt for disappearing messages
    socket.on("mark_messages_read", async ({ senderId, receiverId }) => {
      const sId = typeof senderId === 'object' ? senderId?._id?.toString() : senderId?.toString();
      const rId = typeof receiverId === 'object' ? receiverId?._id?.toString() : receiverId?.toString();
      if (!sId || !rId) return;

      let sObjectId, rObjectId;
      try {
        sObjectId = new mongoose.Types.ObjectId(sId);
        rObjectId = new mongoose.Types.ObjectId(rId);
      } catch (e) {
        sObjectId = sId;
        rObjectId = rId;
      }

      const unreadMessages = await Message.find({
        sender: { $in: [sObjectId, sId] },
        receiver: { $in: [rObjectId, rId] },
        isRead: false,
      });

      const now = new Date();
      const bulkOps = unreadMessages.map((msg) => {
        const update = { isRead: true };
        if (msg.disappearDuration && msg.disappearDuration > 0) {
          update.expiresAt = new Date(now.getTime() + msg.disappearDuration * 3600000);
        }
        return {
          updateOne: {
            filter: { _id: msg._id },
            update: { $set: update },
          },
        };
      });

      if (bulkOps.length > 0) {
        await Message.bulkWrite(bulkOps);
      }

      // Notify sender that their messages were read
      io.to(sId).emit("messagesReadAck", {
        readerId: rId,
        senderId: sId,
      });

      io.to(rId).emit("unreadMessageCountUpdated", {
        friendId: sId,
        count: 0,
      });
      io.to(rId).emit("update_unseen_count", {
        friendId: sId,
        count: 0,
      });
    });

    socket.on("sendFriendRequest", async ({ senderId, receiverId }) => {
      try {
        const receiver = await User.findById(receiverId);
        const sender = await User.findById(senderId);

        if (!receiver || !sender) return;

        // Avoid duplicate requests
        if (receiver.friendRequests.includes(senderId)) return;

        // Add the senderId to the receiver's friendRequests list
        receiver.friendRequests.push(senderId);
        await receiver.save();

        // Send real-time notification to the receiver (if online)
        const receiverSocketId = users.get(receiverId); // Assuming you maintain a map of online users
        if (receiverSocketId) {
          io.to(receiverSocketId).emit("friendRequestReceived", {
            senderId: sender._id,
            username: sender.username,
            profilePic: sender.profilePic,
          });
        }

        // Trigger background push notification for friend request
        sendPushNotification(receiverId, {
          title: "Chugli",
          body: "New friend request received!",
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          data: {
            type: "friend_request",
            senderId: senderId,
          },
        }).catch((err) => console.error("Error in friend request push sending:", err));

        // Confirm to sender that request was sent
        const senderSocketId = users.get(senderId);
        if (senderSocketId) {
          io.to(senderSocketId).emit("friendRequestSent", {
            receiverId,
          });
        }
      } catch (error) {
        console.error("Error sending friend request:", error);
      }
    });

    // Get list of user IDs that the current user has sent friend requests to
    socket.on("getSentFriendRequests", async ({ userId }) => {
      try {
        // Find all users who have this userId in their friendRequests array
        const usersWithPendingRequests = await User.find(
          { friendRequests: userId },
          { _id: 1 }
        );
        const sentIds = usersWithPendingRequests.map((u) => u._id.toString());
        socket.emit("sentFriendRequestsList", sentIds);
      } catch (error) {
        console.error("❌ Error in getSentFriendRequests:", error.message);
        socket.emit("sentFriendRequestsList", []);
      }
    });

    socket.on("getFriendRequests", async ({ userId }) => {
      try {
        const user = await User.findById(userId).populate(
          "friendRequests",
          "_id username name profilePic email"
        );
        if (!user) {
          return socket.emit("friendRequestsList", []);
        }
        const friendRequests = user.friendRequests.map((requester) => ({
          _id: requester._id,
          username: requester.username,
          name: requester.name,
          profilePic: requester.profilePic,
        }));

        socket.emit("friendRequestsList", friendRequests);
      } catch (error) {
        console.error("❌ Error in getFriendRequests:", error.message);
        socket.emit("friendRequestsList", []);
      }
    });

    // Get detailed sent friend requests (with username + profilePic)
    socket.on("getSentFriendRequestsDetailed", async ({ userId }) => {
      try {
        const usersWithPendingRequests = await User.find(
          { friendRequests: userId },
          { _id: 1, username: 1, profilePic: 1 }
        );
        socket.emit("sentFriendRequestsDetailedList", usersWithPendingRequests);
      } catch (error) {
        console.error("❌ Error in getSentFriendRequestsDetailed:", error.message);
        socket.emit("sentFriendRequestsDetailedList", []);
      }
    });

    // Cancel a sent friend request
    socket.on("cancelFriendRequest", async ({ senderId, receiverId }) => {
      try {
        const receiver = await User.findById(receiverId);
        if (!receiver) return;

        receiver.friendRequests = receiver.friendRequests.filter(
          (id) => id.toString() !== senderId
        );
        await receiver.save();

        // Notify sender
        const senderSocketId = users.get(senderId);
        if (senderSocketId) {
          io.to(senderSocketId).emit("friendRequestCancelled", { receiverId });
        }

        // Notify receiver to remove from their incoming list
        const receiverSocketId = users.get(receiverId);
        if (receiverSocketId) {
          io.to(receiverSocketId).emit("friendRequestRemoved", { senderId });
        }
      } catch (error) {
        console.error("❌ Error cancelling friend request:", error.message);
      }
    });

    //Join Group room

    socket.on("joinGroup", (groupId) => {
      socket.join(groupId);
      // console.log(`Joined group ${groupId}`);
    });

    //create a new group
    socket.on(
      "createGroup",
      ({ groupId, adminId, members, groupName, superAdmin }) => {
        groups.set(groupId, {
          members: new Set(members),
          admins: new Set(adminId),
          groupName: groupName,
          superAdmin: superAdmin,
        });

        // io.emit("newGroupCreated", {
        //   _id: groupId,
        //   groupName,
        //   groupProfilePic: "https://some-url.com/pic.jpg", // optional if you save it
        //   groupMember: members,
        //   admins: adminId,
        //   superAdmin,
        // });
        // console.log("groups", groups);
        // console.log(`👥 Group ${groupName} created by ${adminId}`);
      }
    );

    // socket.on("sendGroupMessage", async ({ groupId, senderId, content, media }) => {
    //   const group = groups.get(groupId);
    //   if (group && group.members.has(senderId)) {
    //     const saveMessage = await SendGroupMessage({
    //       groupId,
    //       senderId,
    //       content,
    //       media,
    //     })
    //     // group.members.forEach((memberId) => {
    //     //   const memberSocket = users.get(memberId);
    //     //   if (memberSocket) {
    //     //     io.to(memberSocket).emit("receiverGroupMessage", saveMessage);
    //     //   }
    //     // });
    //     socket.to(groupId).emit("receiverGroupMessage", saveMessage); // others
    // socket.emit("receiverGroupMessage", saveMessage); // sender
    //     console.log(`📢 Group message sent to group ${groupId}`);
    //   } else {
    //     console.log(`❌ Sender not part of group ${groupId}`);
    //   }
    // });
    socket.on(
      "sendGroupMessage",
      async ({ groupId, senderId, content, media }) => {
        let group = groups.get(groupId);

        // Extra check if sender is not found
        if (!group || !group.members.has(senderId)) {
          const dbGroup = await Group.findById(groupId);
          if (!dbGroup || !dbGroup.groupMember.map(String).includes(senderId)) {
            // return console.log(`❌ Sender not part of group ${groupId}`);
            return socket.emit("error", {
              message: `Sender not part of group ${groupId}`,
            });
          }

          // Sync memory state
          groups.set(groupId, {
            members: new Set(dbGroup.groupMember.map(String)),
            admins: new Set(dbGroup.admins.map(String)),
            groupName: dbGroup.groupName,
            superAdmin: String(dbGroup.superAdmin),
          });

          group = groups.get(groupId); // reassign
        }
        // console.log("groupId", groupId);

        // const saveMessage = await SendGroupMessageToDb({
        //   groupId:groupId,
        //   senderId:senderId,
        //   content:content,
        //   media:media
        //  });
        // console.log("socketGroupSaveMessage", saveMessage)
        // socket.to(groupId).emit("receiverGroupMessage", saveMessage);
        // socket.emit("receiverGroupMessage", saveMessage);
        console.log(`📢 Group message sent to group ${groupId}`);
      }
    );

    socket.on("groupMessagesRead", async ({ groupId, readerId }) => {
      if (!groupId || !readerId) return;

      const group = await Group.findById(groupId);
      if (!group) return;

      const allMembersSet = new Set();
      (group.groupMember || []).forEach((m) => allMembersSet.add(m.toString()));
      (group.admins || []).forEach((m) => allMembersSet.add(m.toString()));
      if (group.superAdmin) allMembersSet.add(group.superAdmin.toString());
      const totalMembers = Array.from(allMembersSet);

      let rObjectId;
      try {
        rObjectId = new mongoose.Types.ObjectId(readerId);
      } catch (e) {
        rObjectId = readerId;
      }

      // Step 1: Add readerId to seenBy of all group messages in this group
      await GroupMessage.updateMany(
        {
          groupId,
          seenBy: { $nin: [rObjectId, readerId.toString()] },
        },
        {
          $addToSet: { seenBy: rObjectId },
        }
      );

      // Step 2: Check for active messages where ALL group members have now seen the message
      const activeMessages = await GroupMessage.find({
        groupId,
        $or: [
          { expiresAt: null },
          { expiresAt: { $exists: false } },
          { expiresAt: { $gt: new Date() } },
        ],
      });

      const now = Date.now();
      const bulkOps = [];

      for (const msg of activeMessages) {
        const seenIds = (msg.seenBy || []).map((id) =>
          typeof id === "object" ? id._id?.toString() || id.toString() : id.toString()
        );
        if (!seenIds.includes(readerId.toString())) {
          seenIds.push(readerId.toString());
        }

        // Have all members in the group seen this message?
        const allSeen = totalMembers.length > 0 && totalMembers.every((mId) => seenIds.includes(mId));

        // If all members have seen the message and expiresAt is not yet set:
        // Set 1-hour delete timer (3600000 ms)
        if (allSeen && !msg.expiresAt) {
          const oneHourLater = new Date(now + 60 * 60 * 1000);
          bulkOps.push({
            updateOne: {
              filter: { _id: msg._id },
              update: { $set: { expiresAt: oneHourLater } },
            },
          });
        }
      }

      if (bulkOps.length > 0) {
        await GroupMessage.bulkWrite(bulkOps);
      }

      // Step 3: Remove any messages whose 1-hour expiration has already elapsed
      const expiredMessages = await GroupMessage.find({
        groupId,
        expiresAt: { $ne: null, $lte: new Date() },
      });
      if (expiredMessages.length > 0) {
        for (const exp of expiredMessages) {
          io.to(groupId.toString()).emit("messageDeleted", {
            messageId: exp._id.toString(),
            groupId: groupId.toString(),
          });
        }
        await GroupMessage.deleteMany({
          _id: { $in: expiredMessages.map((m) => m._id) },
        });
      }

      // Step 4: Fetch updated messages populated with sender and seenBy
      const updatedMessages = await GroupMessage.find({
        groupId,
        $or: [
          { expiresAt: null },
          { expiresAt: { $exists: false } },
          { expiresAt: { $gt: new Date() } },
        ],
      })
        .populate("sender", "_id username name profilePic groupProfilePic groupName")
        .populate("seenBy", "_id username name profilePic");

      io.to(groupId.toString()).emit("groupSeenUpdate", {
        groupId: groupId.toString(),
        messages: updatedMessages,
      });

      // Reset group unread count for reader
      io.to(readerId.toString()).emit("groupUnreadCountUpdated", {
        groupId: groupId.toString(),
        count: 0,
      });
    });

    socket.on("addToGroup", ({ groupId, adminId, newMemberId }) => {
      const group = groups.get(groupId);
      if (group && group.admins.has(adminId)) {
        group.members.add(newMemberId);

        // console.log(`✅ Member ${newMemberId} added to group ${groupId}`);
      } else {
        console.error(`❌ Unauthorized action by ${adminId}`);
      }
    });

    socket.on("removeFromGroup", ({ groupId, adminId, memberId }) => {
      const group = groups.get(groupId);
      if (group && group.superAdmin === adminId) {
        group.members.delete(memberId);
        // console.log(`🚪 Member ${memberId} removed from group ${groupId}`);
      } else {
        console.error(`❌ Unauthorized action by ${adminId}`);
      }
    });

    socket.on("grantAdmin", ({ groupId, adminId, newAdminId }) => {
      const group = groups.get(groupId);
      if (group && group.superAdmin === adminId) {
        group.admins.add(newAdminId);
        // console.log(`👑 Admin privileges granted to ${newAdminId}`);
      } else {
        console.error(`❌ Unauthorized action by ${adminId}`);
      }
    });

    // ═══════════════════════════════════════════════════
    // Together Room Events
    // ═══════════════════════════════════════════════════

    socket.on("together:create", async ({ type, gameId, targetUserId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const config = await getPublicConfigData();
      if (!isFeatureEnabled(config?.features, "feature_together_hub")) {
        return socket.emit("together:error", {
          code: "FEATURE_DISABLED",
          message: "Together Hub is currently disabled by administrator.",
        });
      }
      if (type === "game" && gameId) {
        const check = await isGameAllowed(gameId);
        if (!check.allowed) {
          return socket.emit("together:error", { code: "FEATURE_DISABLED", message: check.reason });
        }
      }
      if (type === "activity" && gameId) {
        const check = await isActivityAllowed(gameId);
        if (!check.allowed) {
          return socket.emit("together:error", { code: "FEATURE_DISABLED", message: check.reason });
        }
      }

      const result = createRoom(userId, type, gameId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${result.room.roomId}`;
      socket.join(roomSocketId);
      socket.emit("together:created", result.room);
      io.to(roomSocketId).emit("together:state", result.room);

      // If a target user was selected to invite
      if (targetUserId) {
        try {
          const isFriend = await validateFriendship(userId, targetUserId);
          if (isFriend) {
            const hostUser = await User.findById(userId).select("username name profilePic");
            const invitePayload = {
              roomId: result.room.roomId,
              roomType: type,
              gameId: gameId || "tictactoe",
              hostId: userId.toString(),
              hostUsername: hostUser?.name || hostUser?.username || "Friend",
              hostProfilePic: hostUser?.profilePic,
            };

            const targetIdStr = String(targetUserId);
            io.to(targetIdStr).emit("together:inviteReceived", invitePayload);
            // Refresh target's rejoinable rooms list immediately as a backup
            const rejoinList = await getRejoinableRoomsForUser(targetIdStr);
            io.to(targetIdStr).emit("together:rejoinableRooms", rejoinList);

            sendPushNotification(targetUserId, {
              title: "Chugli Together Invite",
              body: `${hostUser?.username || "A friend"} invited you to join a ${type} session!`,
              icon: "/icon-192.png",
              badge: "/icon-192.png",
              data: {
                type: "together_invite",
                roomId: result.room.roomId,
                roomType: type,
                gameId: gameId || "tictactoe",
                hostId: userId,
              },
            }).catch((err) => console.error("Error sending together invite push:", err));
          }
        } catch (err) {
          console.error("Error sending room invitation:", err);
        }
      }
    });

    socket.on("together:join", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      // Validate room exists
      const existingRoom = getRoom(roomId);
      if (!existingRoom) return socket.emit("together:error", { message: "Room not found", code: "ROOM_EXPIRED" });

      // Validate friendship with host
      const isFriend = await validateFriendship(userId, existingRoom.hostId);
      if (!isFriend && userId !== existingRoom.hostId) {
        return socket.emit("together:error", { message: "You must be friends with the host to join" });
      }

      const result = joinRoom(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      socket.join(roomSocketId);
      io.to(roomSocketId).emit("together:joined", { userId, room: result.room });
      io.to(roomSocketId).emit("together:state", result.room);
      if (result.room.gameId === "match_draw") {
        const priv = getMatchDrawPrivateState(roomId, userId);
        if (priv) socket.emit("together:matchDraw:privateState", { roomId, privateState: priv });
      }
    });

    socket.on("together:leave", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = leaveRoom(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      socket.leave(roomSocketId);

      if (result.closed) {
        // Room was closed (host left) — notify all remaining participants
        io.to(roomSocketId).emit("together:closed", { roomId, reason: "host_left" });
        io.emit("together:roomClosed", { roomId });
        // Force all sockets to leave the room channel
        io.in(roomSocketId).socketsLeave(roomSocketId);
      } else {
        io.to(roomSocketId).emit("together:left", { userId, room: result.room });
        io.to(roomSocketId).emit("together:state", result.room);
      }

      socket.emit("together:state", null);
    });

    socket.on("together:close", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = closeRoom(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:closed", { roomId, reason: "host_closed" });
      io.emit("together:roomClosed", { roomId });
      for (const pid of result.participants || []) {
        io.to(String(pid)).emit("together:state", null);
      }
      socket.emit("together:state", null);
      // Force all sockets to leave the room channel
      io.in(roomSocketId).socketsLeave(roomSocketId);
    });

    socket.on("together:declineInvite", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const room = getRoom(roomId);
      if (!room) return;

      const roomSocketId = `together:${roomId}`;

      // Notify room channel and host directly that the invite was declined and room is closed
      io.to(roomSocketId).emit("together:closed", { roomId, reason: "invite_declined" });
      io.emit("together:roomClosed", { roomId });

      if (room.hostId) {
        const hostSocketId = users.get(room.hostId.toString());
        if (hostSocketId) {
          io.to(hostSocketId).emit("together:closed", { roomId, reason: "invite_declined" });
          io.to(hostSocketId).emit("together:state", null);
        }
      }

      // Close the room and clean up on server
      closeRoom(roomId, room.hostId);

      // Force all sockets to leave the room channel
      io.in(roomSocketId).socketsLeave(roomSocketId);
    });

    // ─── Match & Draw (Card Game inside TogetherRoom) ───
    const emitMatchDrawPrivateAll = (roomId, participants = []) => {
      for (const uid of participants) {
        const priv = getMatchDrawPrivateState(roomId, uid);
        if (priv) io.to(String(uid)).emit("together:matchDraw:privateState", { roomId, privateState: priv });
      }
    };

    socket.on("together:matchDraw:swapFirstTurn", ({ roomId, firstPlayerSelection }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = swapMatchDrawFirstTurn(roomId, userId, firstPlayerSelection);
      if (result.error) return socket.emit("together:error", { message: result.error });
      io.to(`together:${roomId}`).emit("together:state", result.room);
    });

    socket.on("together:matchDraw:startGame", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = startMatchDrawGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });
      await applyGamificationLevelToRoom(result.room);
      io.to(`together:${roomId}`).emit("together:state", result.room);
      emitMatchDrawPrivateAll(roomId, result.participants);
    });

    socket.on("together:matchDraw:playCard", async ({ roomId, cardInstanceId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = playMatchDrawCard(roomId, userId, cardInstanceId);
      if (result.error) return socket.emit("together:error", { message: result.error, code: result.code });
      io.to(`together:${roomId}`).emit("together:state", result.room);
      emitMatchDrawPrivateAll(roomId, result.participants);
      if (result.finished) {
        await finalizeGameMatch(roomId, io);
      }
    });

    socket.on("together:matchDraw:drawCard", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = drawMatchDrawCard(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error, code: result.code });
      io.to(`together:${roomId}`).emit("together:state", result.room);
      emitMatchDrawPrivateAll(roomId, result.participants);
      if (result.finished) {
        await finalizeGameMatch(roomId, io);
      }
    });

    socket.on("together:matchDraw:passTurn", ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = passMatchDrawTurn(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error, code: result.code });
      io.to(`together:${roomId}`).emit("together:state", result.room);
      emitMatchDrawPrivateAll(roomId, result.participants);
    });

    socket.on("together:matchDraw:restart", ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = restartMatchDrawGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });
      io.to(`together:${roomId}`).emit("together:state", result.room);
    });

    socket.on("together:pause", ({ roomId, reason }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = pauseRoomGame(roomId, userId, reason || "Viewing Rules");
      if (result.error) return;
      io.to(`together:${roomId}`).emit("together:state", result.room);
    });

    socket.on("together:resume", ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = resumeRoomGame(roomId, userId);
      if (result.error) return;
      io.to(`together:${roomId}`).emit("together:state", result.room);
    });

    socket.on("together:switchingGame", ({ roomId, isSwitching }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const result = setSwitchingGame(roomId, userId, Boolean(isSwitching));
      if (result.error) return;
      io.to(`together:${roomId}`).emit("together:state", result.room);
    });

    socket.on("together:matchDraw:requestPrivate", ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;
      const priv = getMatchDrawPrivateState(roomId, userId);
      if (priv) socket.emit("together:matchDraw:privateState", { roomId, privateState: priv });
    });

    socket.on("together:switchGame", async ({ roomId, gameId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const check = await isGameAllowed(gameId);
      if (!check.allowed) {
        return socket.emit("together:error", { code: "FEATURE_DISABLED", message: check.reason });
      }

      const result = switchGame(roomId, userId, gameId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:update", async ({ roomId, patch }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      if (!patch || typeof patch !== "object") {
        return socket.emit("together:error", { message: "Invalid state patch" });
      }

      const result = updateRoomState(roomId, userId, patch);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:tictactoe:move", async ({ roomId, cellIndex }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = makeTicTacToeMove(roomId, userId, cellIndex);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:tictactoe:restart", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = restartTicTacToeGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:tictactoe:comment", async ({ roomId, text, username }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = addRoomComment(roomId, userId, text, username);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:game:comment", async ({ roomId, text, username }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = addRoomComment(roomId, userId, text, username);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:comment", async ({ roomId, text, username }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = addRoomComment(roomId, userId, text, username);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:room:comment", async ({ roomId, text, username }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = addRoomComment(roomId, userId, text, username);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:tictactoe:swapFirstTurn", async ({ roomId, firstPlayerId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = swapTicTacToeFirstPlayer(roomId, userId, firstPlayerId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:tictactoe:startGame", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = startTicTacToeGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Rock Paper Scissors Listeners ───
    socket.on("together:rps:choice", async ({ roomId, choice }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitRPSChoice(roomId, userId, choice);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:rps:nextRound", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = nextRPSRound(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:rps:restart", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = restartRPSGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Connect 4 Listeners ───
    socket.on("together:connect4:dropToken", async ({ roomId, colIndex }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = makeConnect4Move(roomId, userId, colIndex);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:connect4:startGame", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = startConnect4Game(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:connect4:swapFirstTurn", async ({ roomId, firstPlayerId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = swapConnect4FirstPlayer(roomId, userId, firstPlayerId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:connect4:restart", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = restartConnect4Game(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Memory Match Listeners ───
    socket.on("together:memory:flipCard", async ({ roomId, cardIndex }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = flipMemoryCard(roomId, userId, cardIndex);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:memory:resetFlipped", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = resetMemoryFlippedCards(roomId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:memory:swapFirstTurn", async ({ roomId, firstPlayerId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = swapMemoryFirstPlayer(roomId, userId, firstPlayerId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:memory:startGame", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = startMemoryGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:memory:restart", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = restartMemoryGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Drawing Board Listeners ───
    socket.on("together:drawing:addElement", async ({ roomId, element }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = addDrawingElement(roomId, userId, element);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:drawing:clear", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = clearDrawingBoard(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:drawing:switchMode", async ({ roomId, mode }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = switchDrawingMode(roomId, userId, mode);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:drawing:submitSecret", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitSecretDrawing(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:drawing:resetSecret", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = resetSecretMindMatch(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:drawing:resetMindMatch", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = resetMindMatch(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Trivia Quiz Listeners ───
    socket.on("together:quiz:swapFirstTurn", async ({ roomId, firstPlayerId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = swapQuizFirstPlayer(roomId, userId, firstPlayerId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:quiz:startGame", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = startQuizGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:quiz:submitCustomQuestion", async ({ roomId, questionText, audioData, options, correctIndex }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitCustomQuizQuestion(roomId, userId, { questionText, audioData, options, correctIndex });
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:quiz:submitAnswer", async ({ roomId, questionIndex, optionIndex }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitQuizAnswer(roomId, userId, questionIndex, optionIndex);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:quiz:restart", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = restartQuizGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Catch My Partner Listeners ───
    socket.on("together:catchpartner:start", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = startCatchPartnerGame(roomId, userId, io);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:catchpartner:swapFirstRole", async ({ roomId, firstCatcherId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = swapCatchPartnerFirstRole(roomId, userId, firstCatcherId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:catchpartner:move", async ({ roomId, position }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = moveCatchPartnerPlayer(roomId, userId, position, io);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:catchpartner:nextRound", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = nextCatchPartnerRound(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
      await finalizeGameMatch(roomId, io);
    });

    socket.on("together:catchpartner:restart", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = restartCatchPartnerGame(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      await applyGamificationLevelToRoom(result.room);

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    // ─── Couple Activities Listeners ───
    socket.on("together:activity:submitAnswer", async ({ roomId, answer }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitActivityAnswer(roomId, userId, answer);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:nextPrompt", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = nextActivityPrompt(roomId, userId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:selectTruthOrDare", async ({ roomId, choice }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = selectTruthOrDare(roomId, userId, choice);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:submitTruthOrDareQuestion", async ({ roomId, customText, audioData }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitTruthOrDareQuestion(roomId, userId, customText, audioData);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:submitTruthOrDareAnswer", async ({ roomId, answerText, audioData }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = submitTruthOrDareAnswer(roomId, userId, answerText, audioData);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:switchCategory", async ({ roomId, category }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = switchActivityCategory(roomId, userId, category);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:activity:switchActivity", async ({ roomId, newActivityId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = switchActivity(roomId, userId, newActivityId);
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:watch:updateState", async ({ roomId, action, position, mediaUrl, mediaTitle, text, username }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = updateWatchState(roomId, userId, { action, position, mediaUrl, mediaTitle, text, username });
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:music:updateState", async ({ roomId, action, position, trackIndex, track, text, username }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:error", { message: "Not authenticated" });

      const result = updateMusicState(roomId, userId, { action, position, trackIndex, track, text, username });
      if (result.error) return socket.emit("together:error", { message: result.error });

      const roomSocketId = `together:${roomId}`;
      io.to(roomSocketId).emit("together:state", result.room);
    });

    socket.on("together:getState", async ({ roomId }) => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return socket.emit("together:state", null);

      // If roomId provided, get that room; otherwise get user's current room
      let room;
      if (roomId) {
        room = getRoom(roomId);
        if (room && !room.participants.includes(userId)) {
          return socket.emit("together:error", { message: "You are not in this room" });
        }
      } else {
        room = getRoomForUser(userId);
      }

      socket.emit("together:state", room || null);

      // If user is in a room, make sure they're in the socket room channel (reconnect case)
      if (room) {
        socket.join(`together:${room.roomId}`);
      }
    });

    socket.on("together:getRejoinableRooms", async () => {
      const userId = getSocketUserId(socket, users);
      if (!userId) return;

      const rejoinableRooms = await getRejoinableRoomsForUser(userId);
      socket.emit("together:rejoinableRooms", rejoinableRooms);
    });

    // ═══════════════════════════════════════════════════
    // Disconnect
    // ═══════════════════════════════════════════════════

    socket.on("disconnect", () => {
      let disconnectedUserId = socket.userId;
      if (!disconnectedUserId) {
        for (let [key, value] of users.entries()) {
          if (value === socket.id) {
            disconnectedUserId = key;
            break;
          }
        }
      }

      if (disconnectedUserId) {
        const uIdStr = String(disconnectedUserId);
        recordSocketActivity({
          socket,
          action: "socket.disconnected",
          outcome: "success",
          metadata: { userId: uIdStr },
        }).catch(() => {});
        const sSet = userSockets.get(uIdStr);
        if (sSet) {
          sSet.delete(socket.id);
          if (sSet.size === 0) {
            userSockets.delete(uIdStr);
            users.delete(uIdStr);
            onlineUsers.delete(uIdStr);
            io.emit("getOnlineUsers", Array.from(onlineUsers));
            io.emit("onlineUsers", Array.from(onlineUsers));
            io.emit("userOffline", uIdStr);
            io.emit("userOffline", { userId: uIdStr });
          }
        } else {
          users.delete(uIdStr);
          onlineUsers.delete(uIdStr);
          io.emit("getOnlineUsers", Array.from(onlineUsers));
          io.emit("onlineUsers", Array.from(onlineUsers));
          io.emit("userOffline", uIdStr);
          io.emit("userOffline", { userId: uIdStr });
        }

        // Auto-leave Together room after a 30s grace period for reconnection
        if (disconnectTimers.has(uIdStr)) {
          clearTimeout(disconnectTimers.get(uIdStr));
        }

        const timer = setTimeout(() => {
          disconnectTimers.delete(uIdStr);
          const result = handleTogetherDisconnect(disconnectedUserId);
          if (result && result.roomId) {
            const roomSocketId = `together:${result.roomId}`;
            if (result.closed) {
              io.to(roomSocketId).emit("together:closed", { roomId: result.roomId, reason: "host_disconnected" });
              io.in(roomSocketId).socketsLeave(roomSocketId);
            } else if (result.room) {
              io.to(roomSocketId).emit("together:left", { userId: disconnectedUserId, room: result.room });
              io.to(roomSocketId).emit("together:state", result.room);
            }
          }
        }, 30000); // 30-second grace window

        disconnectTimers.set(uIdStr, timer);
      }
    });
  });
};

function forceLogoutUser(io, userId, reason = "ACCOUNT_SUSPENDED", message = "Your session was terminated by an administrator.") {
  if (!io || !userId) return;
  const uIdStr = String(userId);
  io.to(uIdStr).emit("auth:force_logout", { reason, message });
  const sSet = userSockets.get(uIdStr);
  if (sSet) {
    for (const sockId of Array.from(sSet)) {
      const sock = io.sockets.sockets.get(sockId);
      if (sock) {
        sock.disconnect(true);
      }
    }
    userSockets.delete(uIdStr);
  }
  users.delete(uIdStr);
  onlineUsers.delete(uIdStr);
  io.emit("getOnlineUsers", Array.from(onlineUsers));
  io.emit("onlineUsers", Array.from(onlineUsers));
  io.emit("userOffline", uIdStr);
  io.emit("userOffline", { userId: uIdStr });
}

module.exports = { initializeSocket, forceLogoutUser };
