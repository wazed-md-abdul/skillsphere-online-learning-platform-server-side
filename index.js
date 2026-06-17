require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { MongoClient, ObjectId } = require("mongodb");
const fs = require("fs");
const path = require("path");
const dns = require("dns");

dns.setDefaultResultOrder("ipv4first");

const app = express();
const PORT = process.env.PORT || 5000;

app.use(express.json());
app.use(cors({
  origin: true,
  credentials: true
}));

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI is not set!");
  process.exit(1);
}

let client;
let db;

async function connectToDb() {
  if (db) return db;
  if (!client) {
    client = new MongoClient(uri);
    await client.connect();
  }
  db = client.db("SkillSphare");
  return db;
}

// Seeding logic
async function seedDatabase() {
  try {
    const database = await connectToDb();
    const coursesCollection = database.collection("courses");
    const blogsCollection = database.collection("blogs");

    const courseCount = await coursesCollection.countDocuments();
    const blogCount = await blogsCollection.countDocuments();

    if (courseCount === 0 || blogCount === 0) {
      const dataPath = path.join(__dirname, "data.json");
      if (fs.existsSync(dataPath)) {
        const fileContent = fs.readFileSync(dataPath, "utf-8");
        const jsonData = JSON.parse(fileContent);

        if (courseCount === 0 && jsonData.data && jsonData.data.length > 0) {
          await coursesCollection.insertMany(jsonData.data);
          console.log("Seeded courses collection successfully.");
        }

        if (blogCount === 0 && jsonData.blogs && jsonData.blogs.length > 0) {
          await blogsCollection.insertMany(jsonData.blogs);
          console.log("Seeded blogs collection successfully.");
        }
      }
    }
  } catch (error) {
    console.error("Database seeding failed:", error);
  }
}

// User session helper
async function getSessionUser(req, database) {
  let token = null;

  // 1. Extract from headers cookie
  if (req.headers.cookie) {
    const cookies = Object.fromEntries(
      req.headers.cookie.split(";").map(c => {
        const [k, ...v] = c.trim().split("=");
        return [k, v.join("=")];
      })
    );
    token = cookies["better-auth.session_token"];
  }

  // 2. Extract from Authorization header
  if (!token && req.headers.authorization) {
    const parts = req.headers.authorization.split(" ");
    if (parts.length === 2 && parts[0] === "Bearer") {
      token = parts[1];
    }
  }

  if (!token) return null;

  const session = await database.collection("session").findOne({ token });
  if (!session || new Date(session.expiresAt) < new Date()) {
    return null;
  }

  const user = await database.collection("user").findOne({ _id: session.userId });
  return user;
}

// Middleware to run seeding automatically on request
app.use(async (req, res, next) => {
  await seedDatabase();
  next();
});

// Routes
app.get("/", (req, res) => {
  res.json({ status: "running", service: "SkillSphare Backend Server" });
});

// Get Courses with filters and search
app.get(["/courses", "/api/courses"], async (req, res) => {
  try {
    const database = await connectToDb();
    const { q, category, level } = req.query;
    const query = {};

    if (q) {
      query.$or = [
        { title: { $regex: q, $options: "i" } },
        { description: { $regex: q, $options: "i" } }
      ];
    }

    if (category && category !== "all") {
      query.category = category;
    }

    if (level && level !== "all") {
      query.level = level;
    }

    const courses = await database.collection("courses").find(query).toArray();
    const sanitizedCourses = courses.map(course => ({
      ...course,
      _id: course._id.toString()
    }));

    res.json({ success: true, data: sanitizedCourses });
  } catch (error) {
    console.error("GET /courses error:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get Blogs
app.get(["/blogs", "/api/blogs"], async (req, res) => {
  try {
    const database = await connectToDb();
    const blogs = await database.collection("blogs").find({}).toArray();
    const sanitizedBlogs = blogs.map(blog => ({
      ...blog,
      _id: blog._id.toString()
    }));
    res.json({ success: true, data: sanitizedBlogs });
  } catch (error) {
    console.error("GET /blogs error:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Enroll in a course
app.post(["/enroll", "/api/enroll"], async (req, res) => {
  try {
    const database = await connectToDb();
    const user = await getSessionUser(req, database);

    if (!user) {
      return res.status(401).json({ success: false, error: "Unauthorized. Please log in." });
    }

    const { courseId } = req.body;
    if (!courseId) {
      return res.status(400).json({ success: false, error: "Course ID is required." });
    }

    const enrollmentsCol = database.collection("enrollments");

    // Check existing
    const existing = await enrollmentsCol.findOne({
      userId: user._id,
      courseId: courseId
    });

    if (existing) {
      return res.json({
        success: true,
        message: "Already enrolled.",
        data: existing
      });
    }

    const newEnrollment = {
      userId: user._id,
      courseId: courseId,
      progress: 0,
      lastActive: "Just now",
      enrolledAt: new Date()
    };

    const result = await enrollmentsCol.insertOne(newEnrollment);

    res.json({
      success: true,
      message: "Successfully enrolled.",
      data: { ...newEnrollment, _id: result.insertedId.toString() }
    });
  } catch (error) {
    console.error("POST /enroll error:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get user enrolled courses
app.get(["/enrollments", "/api/enrollments"], async (req, res) => {
  try {
    const database = await connectToDb();
    const user = await getSessionUser(req, database);

    if (!user) {
      return res.status(401).json({ success: false, error: "Unauthorized. Please log in." });
    }

    const enrollmentsCol = database.collection("enrollments");
    const coursesCol = database.collection("courses");

    const enrollments = await enrollmentsCol.find({ userId: user._id }).toArray();

    if (enrollments.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const courseIds = enrollments.map(e => e.courseId);
    const courses = await coursesCol.find({ id: { $in: courseIds } }).toArray();

    const enrolledCourses = enrollments.map(enrollment => {
      const course = courses.find(c => c.id === enrollment.courseId);
      if (!course) return null;
      return {
        ...course,
        _id: course._id.toString(),
        progress: enrollment.progress ?? 0,
        lastActive: enrollment.lastActive ?? "Just now"
      };
    }).filter(Boolean);

    res.json({ success: true, data: enrolledCourses });
  } catch (error) {
    console.error("GET /enrollments error:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// For local development
if (process.env.NODE_ENV !== "production") {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;
