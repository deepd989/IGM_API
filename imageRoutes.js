const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { GoogleGenerativeAI } = require("@google/generative-ai");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// --- AI Setup & Constants ---
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash-image" });
const IMAGE_DIR = path.join(__dirname, 'images');

if (!fs.existsSync(IMAGE_DIR)) {
    fs.mkdirSync(IMAGE_DIR);
}

// --- Helper Functions ---
const getStoredUserFace = (userId) => {
    const filePath = path.join(IMAGE_DIR, `dp_${userId}.png`);
    if (!fs.existsSync(filePath)) return null;
    return {
        inlineData: { data: fs.readFileSync(filePath).toString('base64'), mimeType: 'image/png' }
    };
};

const buildPromptText = (outfitType, outfitColor, files) => {
    let outfitStr = outfitType
        ? `The person in the first image (userFace) should be wearing a ${outfitColor ? outfitColor + ' ' : ''}${outfitType} outfit.`
        : `Choose an elegant outfit and color that perfectly matches and complements the jewelry provided in the images.`;

    let text = `Create a professional high-quality fashion photograph. ${outfitStr} 
                It is extremely important to clearly show and prominently feature all the jewelry items provided.`;

    const instructions = {
        earring: " Incorporate the earrings.",
        necklace: " The person should be wearing the necklace prominently.",
        pendant: " The person should be wearing the pendant.",
        ring: " Include the ring on the person's hand.",
        bracelet: " The person should be wearing the bracelet.",
        bangle: " The person should be wearing the bangle."
    };

    Object.keys(instructions).forEach(key => { if (files[key]) text += instructions[key]; });
    text += " Ensure the person's facial features remain consistent with the first image. Lighting should be studio-quality.";
    return text;
};

const callGeminiImageGenerator = async (promptParts) => {
    const result = await model.generateContent({
        contents: [{ role: 'user', parts: promptParts }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
    });
    const response = await result.response;
    return response.candidates[0].content.parts.find(p => p.inlineData);
};

// Stored files are named `dp_<userId>.png` (profile picture) or
// `<productId>_<userId>.png` (generated image), so the owner is always the
// segment after the last underscore. Matching on that parsed segment instead of
// building a path out of the request keeps traversal-style input harmless.
const listUserImages = (userId) => fs.readdirSync(IMAGE_DIR).filter(name => {
    if (!name.endsWith('.png')) return false;
    const base = name.slice(0, -4);
    const sep = base.lastIndexOf('_');
    return sep !== -1 && base.slice(sep + 1) === userId;
});

const fetchImageFromUrl = async (url) => {
    let response;
    try {
        response = await axios.get(url, { responseType: 'arraybuffer', headers: { 'User-Agent': 'Mozilla/5.0' } });
    } catch (error) {
        // Temporary diagnostics: show who refused the download (origin vs. a WAF/CDN in front of it).
        const upstream = { url, status: error.response?.status, code: error.code, message: error.message };
        if (error.response) {
            upstream.headers = error.response.headers;
            upstream.body = Buffer.from(error.response.data || '').toString('utf8').slice(0, 1000);
        }
        console.error('[fetchImageFromUrl] download failed:', JSON.stringify(upstream));
        error.upstream = upstream;
        throw error;
    }
    return { inlineData: { data: Buffer.from(response.data).toString('base64'), mimeType: response.headers['content-type'] || 'image/jpeg' } };
};

const JEWELLERY_TYPES = ['earring', 'necklace', 'pendant', 'ring', 'bracelet', 'bangle'];

// Multipart parser for /generateImageByUpload: one optional image per jewellery type.
const jewelleryUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (file.mimetype.startsWith('image/')) return cb(null, true);
        const err = new Error(`${file.fieldname} must be an image, got ${file.mimetype}.`);
        err.status = 400;
        cb(err);
    },
}).fields(JEWELLERY_TYPES.map(name => ({ name, maxCount: 1 })));

// Runs multer and turns its errors (bad type, too large, unknown field) into 400s.
const parseJewelleryUpload = (req, res, next) => jewelleryUpload(req, res, (err) => {
    if (!err) return next();
    const status = err.status || (err instanceof multer.MulterError ? 400 : 500);
    const message = err.code === 'LIMIT_UNEXPECTED_FILE'
        ? `Unexpected file field "${err.field}". Allowed: ${JEWELLERY_TYPES.join(', ')}.`
        : err.message;
    res.status(status).json({ error: message });
});

// Shared try-on flow. `jewellery` maps a jewellery type to a Gemini inlineData
// part, or to a function returning one: the function form lets the URL route
// skip downloads when the result is already cached.
const generateTryOn = async (res, { userId, productId, outfitType, outfitColor, jewellery }) => {
    const filePath = path.join(IMAGE_DIR, `${productId}_${userId}.png`);

    if (fs.existsSync(filePath)) {
        res.set('Content-Type', 'image/png');
        return res.send(fs.readFileSync(filePath));
    }

    const userFace = getStoredUserFace(userId);
    console.log("User face retrieved:", !!userFace);
    if (!userFace) return res.status(404).json({ error: "User profile picture not found." });

    const promptText = buildPromptText(outfitType, outfitColor, jewellery);
    const jewelleryImages = await Promise.all(
        Object.values(jewellery).map(part => (typeof part === 'function' ? part() : part))
    );

    const imagePart = await callGeminiImageGenerator([{ text: promptText }, userFace, ...jewelleryImages]);
    const imgBuffer = Buffer.from(imagePart.inlineData.data, 'base64');

    fs.writeFileSync(filePath, imgBuffer);
    res.set('Content-Type', imagePart.inlineData.mimeType);
    res.send(imgBuffer);
};

// --- Endpoints ---

router.post('/uploadDp', upload.single('userFace'), (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId || !req.file) return res.status(400).json({ error: "userId and userFace required." });
        fs.writeFileSync(path.join(IMAGE_DIR, `dp_${userId}.png`), req.file.buffer);
        res.status(200).json({ message: "Profile picture uploaded." });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

router.post('/generateImageByUrl', upload.none(), async (req, res) => {
    try {
        const { userId, productId, outfitType = 'any outfit that goes with the jewellery', outfitColor = 'any color', jewelleryUrls } = req.body;
        const urls = JSON.parse(jewelleryUrls || "{}");
        if (!userId || !productId) return res.status(400).json({ error: "userId and productId are required." });

        const jewellery = {};
        Object.keys(urls).forEach(key => { jewellery[key] = () => fetchImageFromUrl(urls[key]); });

        await generateTryOn(res, { userId, productId, outfitType, outfitColor, jewellery });
    } catch (error) { res.status(500).json({ error: error.message, ...(error.upstream && { upstream: error.upstream }) }); }
});

// Same as /generateImageByUrl, but the caller uploads the jewellery images
// directly (multipart file fields named earring, necklace, pendant, ring,
// bracelet, bangle) so the server never has to download them.
router.post('/generateImageByUpload', parseJewelleryUpload, async (req, res) => {
    try {
        const { userId, productId, outfitType = 'any outfit that goes with the jewellery', outfitColor = 'any color' } = req.body;
        if (!userId || !productId) return res.status(400).json({ error: "userId and productId are required." });

        const jewellery = {};
        Object.entries(req.files || {}).forEach(([type, [file]]) => {
            jewellery[type] = { inlineData: { data: file.buffer.toString('base64'), mimeType: file.mimetype } };
        });
        if (!Object.keys(jewellery).length) {
            return res.status(400).json({ error: `At least one jewellery image is required (fields: ${JEWELLERY_TYPES.join(', ')}).` });
        }

        await generateTryOn(res, { userId, productId, outfitType, outfitColor, jewellery });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

router.get('/getImage/:id', (req, res) => {
    const filePath = path.join(IMAGE_DIR, `${req.params.id}.png`);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Image not found." });
    res.set('Content-Type', 'image/png');
    res.send(fs.readFileSync(filePath));
});

// Removes every image belonging to the user: the profile picture and all
// generated ones. Deleting a user with no images is a no-op 200, so retries
// stay safe.
router.delete('/deleteUserImages/:userId', (req, res) => {
    try {
        const { userId } = req.params;
        if (!userId.trim()) return res.status(400).json({ error: "userId is required." });

        const deleted = [];
        const failed = [];

        listUserImages(userId).forEach(name => {
            try {
                fs.unlinkSync(path.join(IMAGE_DIR, name));
                deleted.push(name);
            } catch (error) {
                failed.push({ file: name, error: error.message });
            }
        });

        if (failed.length) {
            return res.status(500).json({ error: "Some images could not be deleted.", deleted, failed });
        }

        res.status(200).json({ message: `Deleted ${deleted.length} image(s) for user ${userId}.`, deletedCount: deleted.length, deleted });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

module.exports = router;