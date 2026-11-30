# Shared Scheme widgets

Select **Launch** to run this scene. Drag the slider to move the sun, tap the toggle to switch between day and night, or tap the picker to change the sun's colour. After launch, the picture updates as you edit the controls.

```scheme live
(button "Launch")
(define x (slider 72 24 216 4))
(define night? (toggle #f))
(define hue
  (pick "orange" '("orange" "red")))

(define sky (drawing 240 78))
(define (paint d t)
  (define drift (- t (floor t)))
  (drawing-color! d
    (if night? "#18294c" "#e2f4ff"))
  (drawing-rect! d 0 0 240 78)
  (drawing-color! d hue)
  (drawing-circle! d x 32 21)
  (drawing-color! d "#549ac9")
  (drawing-line! d 0 61 240 61)
  (drawing-circle! d
    (+ 12 (* 216 drift)) 68 4))
(paint sky 0)
(drawing-on-frame! sky paint 15)
sky
```
