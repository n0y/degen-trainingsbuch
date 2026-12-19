'use strict'

// Die 404-Seite gehört zu keiner Komponente, deshalb hat sie in Antora kein `page.navigation`.
// Diese Extension hängt die Navigation jeder Komponentenversion an das Versionsobjekt,
// damit das UI sie über `site.components.<name>.latest.navigation` rendern kann.
module.exports.register = function () {
  this.once('navigationBuilt', ({ contentCatalog, navigationCatalog }) => {
    for (const component of contentCatalog.getComponents()) {
      for (const componentVersion of component.versions) {
        componentVersion.navigation = navigationCatalog.getNavigation(component.name, componentVersion.version) || []
      }
    }
  })
}
