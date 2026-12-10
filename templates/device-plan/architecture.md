# Architecture

FILL-IN a paragraph: the boards, what each one's firmware does, and the links between them. The container ids in the diagram are the `board` names of the pinmux files.

```mermaid
C4Container
    title FILL-IN device name: containers
    Person(user, "FILL-IN user", "FILL-IN what they do with it")
    System_Boundary(device, "FILL-IN device name") {
        Container(main, "Main board", "FILL-IN chip, framework", "FILL-IN what its firmware does")
    }
    Rel(user, main, "FILL-IN interaction")
```
