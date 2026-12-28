# Backlog

- [ ] Replace the cloud "Computer Vision" model (Gemini API) with a locally trained model, to cut token costs and gain control over Iconic Blue detection quality.
  Training data is being kept for this: every listing you review gets its photos archived (`cv_photos`, up to 3 per listing) next to your verdict and each model's answer (`cv_labels`). Worth starting at a few hundred reviews; `node src/ai/eval.js` measures any new check against them.
- [ ] Fine-tune YOLO.
- [ ] Detect with CV whether a bike is complete or in parts.
- [ ] More Discord alerts, beyond new YZ 250 listings and watched-bike price drops: other models, only Iconic Blue (after the colour check), per-person filters instead of one shared channel.
- [ ] Recognise the bike itself from its photos: catch quads and other brands, check the model year from the plastics generation.
