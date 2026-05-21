const googleMock = {
  list(folderId = "root") {
    const data = {
      root: [
        { id: "work", name: "Work", type: "folder" },
        { id: "photos", name: "Photos", type: "folder" },
        { id: "readme", name: "readme.txt", type: "file" }
      ],
      work: [
        { id: "report", name: "report.pdf", type: "file" },
        { id: "plans", name: "plans.docx", type: "file" }
      ],
      photos: [
        { id: "vacation", name: "vacation.jpg", type: "file" }
      ]
    };

    return data[folderId] || [];
  }
};

module.exports = { googleMock };
